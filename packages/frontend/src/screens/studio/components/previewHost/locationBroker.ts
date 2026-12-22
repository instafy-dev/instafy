import { HOST_MESSAGE_SOURCE, HOST_MESSAGE_VERSION, isSiteMessageSource } from "./hostMessages";
import {
  adoptLocationSite,
  isLocationStopped,
  recordLocationDelivery,
  setLocationWatching,
  subscribeLocationSites,
  type LocationSiteMeta,
} from "./locationSites";
import { isRecord } from "../../../../utils/isRecord";

/**
 * Studio is the only thing that calls the browser's geolocation. A site shown
 * in a preview asks Studio with `location-request`; Studio answers only the
 * frame on screen, posts to the viewer origin only, and records who got it so
 * the person can see it and stop it. The browser (or the desktop app) asks the
 * person once, for Instafy; no per-site dialogs.
 *
 * Site → Studio: `{source:<the site kit's name>, v:1,
 *   type:"location-request", payload:{id, watch?, highAccuracy?, keepScreenAwake?, navigation?}}`, and
 *   `type:"location-stop", payload:{id}` to end a watch.
 * Studio → site: `{source:"instafy-host", v:1, type:"location", payload:{id,
 *   coords:{latitude, longitude, accuracy, altitude?, heading?, speed?}, timestamp}}`,
 *   `type:"location-error", payload:{id, code}` (which ends that request), or
 *   `type:"location-stop", payload:{id}`.
 *
 * A watch outlives a passing "unavailable" or "timeout" from the browser
 * (Chrome sends one when the position changes, phones when the signal drops):
 * only a watch that never got a position hears it, as its final error.
 */

export type LocationErrorCode = "denied" | "unavailable" | "timeout" | "stopped" | "hidden";

export type LocationRequest = { id: string; watch: boolean; highAccuracy: boolean; keepScreenAwake?: true; navigation?: true };
export type LocationSiteMessage =
  | { type: "location-request"; request: LocationRequest }
  | { type: "location-stop"; id: string };

export type HostLocationMessage =
  | { source: typeof HOST_MESSAGE_SOURCE; v: typeof HOST_MESSAGE_VERSION; type: "location"; payload: { id: string; coords: LocationCoords; timestamp: number } }
  | { source: typeof HOST_MESSAGE_SOURCE; v: typeof HOST_MESSAGE_VERSION; type: "location-error"; payload: { id: string; code: LocationErrorCode } }
  | { source: typeof HOST_MESSAGE_SOURCE; v: typeof HOST_MESSAGE_VERSION; type: "location-stop"; payload: { id: string } };

export type LocationCoords = {
  latitude: number;
  longitude: number;
  accuracy: number;
  altitude?: number;
  heading?: number;
  speed?: number;
};

/** A short opaque id the site picks; it only comes back to that site. */
const REQUEST_ID = /^[A-Za-z0-9:._-]{1,64}$/;

/** Reads a site's location message (shape only; the caller checks where it came from). */
export function parseLocationMessage(data: unknown): LocationSiteMessage | null {
  if (!isRecord(data) || !isSiteMessageSource(data.source)) return null;
  if (data.v !== HOST_MESSAGE_VERSION) return null;
  if (data.type !== "location-request" && data.type !== "location-stop") return null;
  const payload = isRecord(data.payload) ? data.payload : {};
  const id = typeof payload.id === "string" && REQUEST_ID.test(payload.id) ? payload.id : null;
  if (!id) return null;
  if (data.type === "location-stop") return { type: "location-stop", id };
  const request: LocationRequest = { id, watch: payload.watch === true, highAccuracy: payload.highAccuracy === true };
  if (request.watch && payload.keepScreenAwake === true) request.keepScreenAwake = true;
  if (request.watch && payload.navigation === true) request.navigation = true;
  return { type: "location-request", request };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function readCoords(position: GeolocationPosition): LocationCoords | null {
  const { latitude, longitude, accuracy, altitude, heading, speed } = position.coords;
  if (!finite(latitude) || !finite(longitude)) return null;
  const coords: LocationCoords = { latitude, longitude, accuracy: finite(accuracy) ? accuracy : 0 };
  if (finite(altitude)) coords.altitude = altitude;
  if (finite(heading)) coords.heading = heading;
  if (finite(speed)) coords.speed = speed;
  return coords;
}

export function buildLocationMessage(id: string, coords: LocationCoords, timestamp: number): HostLocationMessage {
  return { source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "location", payload: { id, coords, timestamp } };
}

export function buildLocationError(id: string, code: LocationErrorCode): HostLocationMessage {
  return { source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "location-error", payload: { id, code } };
}

export function buildLocationStop(id: string): HostLocationMessage {
  return { source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "location-stop", payload: { id } };
}

/** GeolocationPositionError codes: 1 denied, 2 unavailable, 3 timeout. */
export function locationErrorCode(error: { code?: unknown } | null | undefined): LocationErrorCode {
  return error?.code === 1 ? "denied" : error?.code === 3 ? "timeout" : "unavailable";
}

export type GeolocationLike = Pick<Geolocation, "getCurrentPosition" | "watchPosition" | "clearWatch">;

/** At most this many requests from one frame per window; more get `unavailable`. */
export const LOCATION_RATE_LIMIT = { max: 5, windowMs: 10_000 } as const;
/** Watches one frame may hold at once. */
export const LOCATION_MAX_WATCHES = 3;
export const LOCATION_TIMEOUT_MS = 15_000;
/** A cached fix can outlive a permission grant. Ask for a fresh position even on a quick retry. */
export const LOCATION_MAX_AGE_MS = 0;

export type LocationBrokerDeps = {
  /** The browser's geolocation; null where there is none. */
  geolocation: () => GeolocationLike | null;
  /** The mounted frame's window and viewer origin; null while there is no frame. */
  target: () => { window: Window; origin: string } | null;
  /** The frame is mounted and on screen. */
  visible: () => boolean;
  /** Which site this is (title, space, stable key); null when Studio cannot tell yet. */
  site: () => Promise<LocationSiteMeta | null>;
  /** A position went to this site for the first time on this device. */
  onFirstDelivery?: (site: LocationSiteMeta) => void;
  /** The browser (or the desktop app) refused location to Instafy itself; Studio says how to turn it on. */
  onDenied?: () => void;
  /** A visible watch requesting an awake screen has started or stopped receiving positions. */
  onKeepScreenAwake?: (active: boolean) => void;
  /** Check at request time, before site lookup or the location permission prompt. */
  userGesture?: () => boolean;
  /** First delivered navigation watch through to its end, including any pauses. */
  onNavigationChange?: (navigation: { userInitiated: boolean } | null) => void;
  now?: () => number;
};

export type LocationBroker = {
  /** Studio's own subscription. Only trusted session controls can start it. */
  watchSession: (receive: (message: HostLocationMessage) => void) => () => void;
  /** Handles a `message` event; true when it was a location message from this frame. */
  handleMessage: (event: Pick<MessageEvent, "data" | "origin" | "source">) => boolean;
  /** Pauses watches while hidden, resumes them when shown. */
  setVisible: (visible: boolean) => void;
  /**
   * Ends every watch and drops answers still pending; with a code the site is
   * told why, else it gets `location-stop`.
   */
  stopAll: (code?: LocationErrorCode) => void;
  /**
   * The open preview's record changed (the agent renamed it or changed its path):
   * running watches carry on under the new name, so its 📍 and Stop still reach them.
   */
  siteChanged: (site: LocationSiteMeta | null) => void;
  /**
   * Positions this frame received since it was last loaded fresh, newest
   * last (at most 50). Anything that shares what this pane shows with other
   * people must keep them out (docs/Previews.md, "Location"). They are kept as
   * long as the page may still hold them (in its URL or state), not for a
   * fixed time.
   */
  recentPositions: () => Array<{ latitude: number; longitude: number }>;
  /** The frame was loaded fresh (a new capability or reload): what it held is gone. */
  forgetPositions: () => void;
  dispose: () => void;
};

/** Delivered positions remembered for the shared-view location guard (the newest win). */
const LOCATION_RECENT_MAX = 50;
// Deliberately outside REQUEST_ID. A frame cannot create, replace or stop this watch.
const SESSION_WATCH = "/studio/session";

let brokerCount = 0;
const RECORD_EVERY_MS = 60_000;

/**
 * One broker per preview pane. It answers only its own frame, while that frame
 * is on screen; a watch pauses while the pane is hidden and ends on Stop
 * sharing, Stop showing, leaving the conversation and unmount.
 */
export function createLocationBroker(deps: LocationBrokerDeps): LocationBroker {
  const brokerId = `location-broker-${++brokerCount}`;
  const now = deps.now ?? (() => Date.now());
  const requestTimes: number[] = [];
  /** Pending site and one-shot lookups. Each callback also identifies its request if an id is reused. */
  const pendingLookups = new Map<string, () => void>();
  // A watch survives a pause. Its screen request needs a new fix on resume.
  const watches = new Map<string, LocationRequest & { answered: boolean; awake: boolean; userInitiated: boolean; sampling: boolean }>();
  let keepingScreenAwake = false;
  let navigating = false;
  let nativeWatch: { id: number; highAccuracy: boolean } | null = null;
  let site: LocationSiteMeta | null = null;
  let visible = deps.visible();
  let disposed = false;
  let recordedAt: number | null = null;
  let recent: Array<{ latitude: number; longitude: number; at: number }> = [];
  /** Bumped by stopAll: answers still pending for an earlier page are dropped. */
  let generation = 0;
  let sessionListener: ((message: HostLocationMessage) => void) | null = null;

  const post = (message: HostLocationMessage) => {
    if (message.payload.id === SESSION_WATCH) {
      const receive = sessionListener;
      if (message.type !== "location") sessionListener = null;
      receive?.(message);
      return Boolean(receive);
    }
    const target = deps.target();
    if (!target) return false;
    try {
      target.window.postMessage(message, target.origin);
      return true;
    } catch { return false; }
  };

  const stopped = () => Boolean(site && isLocationStopped(site.key));

  const syncWatchState = () => {
    const current = [...watches.values()];
    const awake = current.some(watch => watch.awake);
    if (awake !== keepingScreenAwake) {
      keepingScreenAwake = awake;
      deps.onKeepScreenAwake?.(awake);
    }
    // Pausing GPS releases the screen, but must not undo the person's choice
    // to return to Studio or re-expand the pane on the next position.
    const route = current.find(watch => watch.navigation && watch.answered);
    if (Boolean(route) !== navigating) {
      navigating = Boolean(route);
      deps.onNavigationChange?.(route ? { userInitiated: route.userInitiated } : null);
    }
  };

  const deliver = (position: GeolocationPosition, oneShotId?: string, recipients?: ReadonlySet<LocationRequest>) => {
    const coords = readCoords(position);
    if (!coords || !site) {
      if (oneShotId) post(buildLocationError(oneShotId, "unavailable"));
      else endWatches("unavailable");
      return;
    }
    const timestamp = finite(position.timestamp) ? position.timestamp : now();
    let deliveredAny = false;
    if (oneShotId) {
      deliveredAny = post(buildLocationMessage(oneShotId, coords, timestamp));
    } else {
      for (const watch of watches.values()) {
        if (recipients && !recipients.has(watch)) continue;
        const delivered = post(buildLocationMessage(watch.id, coords, timestamp));
        deliveredAny ||= delivered;
        watch.answered ||= delivered;
        watch.awake = delivered && watch.keepScreenAwake === true;
      }
      syncWatchState();
    }
    if (!deliveredAny) return;
    recent.push({ latitude: coords.latitude, longitude: coords.longitude, at: now() });
    if (recent.length > LOCATION_RECENT_MAX) recent = recent.slice(-LOCATION_RECENT_MAX);
    // A watch can fire every second; the device's list needs the time to the minute.
    const at = now();
    if (recordedAt !== null && at - recordedAt < RECORD_EVERY_MS) return;
    recordedAt = at;
    const { first } = recordLocationDelivery(site, at);
    if (first) deps.onFirstDelivery?.(site);
  };

  const clearNativeWatch = () => {
    if (nativeWatch) {
      try { deps.geolocation()?.clearWatch(nativeWatch.id); } catch { /* nothing to clear */ }
      nativeWatch = null;
    }
    for (const watch of watches.values()) {
      watch.awake = false;
      watch.sampling = false;
    }
    syncWatchState();
    setLocationWatching(brokerId, null);
  };

  /** Ends every watch: with a code the site hears why, else a plain `location-stop`. */
  const endWatches = (code: LocationErrorCode | null) => {
    const ids = [...watches.keys()];
    watches.clear();
    clearNativeWatch();
    for (const id of ids) post(code ? buildLocationError(id, code) : buildLocationStop(id));
  };

  /** Runs one browser watch for all of this frame's watch ids, while shown and allowed. */
  const syncNativeWatch = () => {
    if (disposed || watches.size === 0 || !visible || !site || stopped()) {
      clearNativeWatch();
      return;
    }
    const highAccuracy = [...watches.values()].some(watch => watch.highAccuracy);
    if (nativeWatch && nativeWatch.highAccuracy === highAccuracy) {
      syncWatchState();
      return;
    }
    clearNativeWatch();
    const geolocation = deps.geolocation();
    if (!geolocation) { endWatches("unavailable"); return; }
    // Neither a replacement frame nor an old callback after resume may
    // receive a fix or keep the screen awake, even if a watch id is reused.
    const owner = deps.target();
    const registration = { id: 0, highAccuracy };
    const current = () => {
      if (nativeWatch !== registration || !visible) return false;
      const target = deps.target();
      if (target && owner?.window === target.window && owner.origin === target.origin) return true;
      watches.clear();
      clearNativeWatch();
      return false;
    };
    registration.id = geolocation.watchPosition(
      position => {
        if (!current()) return;
        if (stopped()) { endWatches("stopped"); return; }
        deliver(position);
      },
      error => {
        if (!current()) return;
        const code = locationErrorCode(error);
        if (code === "denied") { deps.onDenied?.(); endWatches(code); return; }
        // Passing: the browser keeps this watch running. Only watches still waiting for a first position give up.
        const waiting = [...watches.values()].filter(watch => !watch.answered && !watch.sampling);
        if (waiting.length === watches.size) { endWatches(code); return; }
        for (const { id } of waiting) { watches.delete(id); post(buildLocationError(id, code)); }
        syncNativeWatch();
      },
      { enableHighAccuracy: highAccuracy, maximumAge: LOCATION_MAX_AGE_MS },
    );
    nativeWatch = registration;
    setLocationWatching(brokerId, site.key);
  };

  const withinRate = () => {
    const at = now();
    while (requestTimes.length && at - requestTimes[0] >= LOCATION_RATE_LIMIT.windowMs) requestTimes.shift();
    if (requestTimes.length >= LOCATION_RATE_LIMIT.max) return false;
    requestTimes.push(at);
    return true;
  };

  const handleRequest = async (request: LocationRequest, sourceWindow: Window) => {
    const asked = generation;
    // A page that asked is gone when the frame is the same window but stopAll ran since (it navigated).
    const gone = () => disposed || generation !== asked || deps.target()?.window !== sourceWindow;
    const fail = (code: LocationErrorCode) => post(buildLocationError(request.id, code));
    const trusted = request.id === SESSION_WATCH;
    if (!trusted && !withinRate()) return fail("unavailable");
    if (!visible) return fail("hidden");
    const userInitiated = trusted || (request.navigation === true && deps.userGesture?.() === true);
    const hide = () => { if (!gone()) fail("hidden"); };
    const finish = () => {
      if (pendingLookups.get(request.id) !== hide) return false;
      pendingLookups.delete(request.id);
      return !gone();
    };
    pendingLookups.set(request.id, hide);
    const resolved = await deps.site().catch(() => null);
    // The frame may have changed while Studio looked the site up.
    if (!finish()) return;
    if (!resolved) return fail("unavailable");
    adoptLocationSite(resolved);
    if (site && site.key !== resolved.key) recordedAt = null;
    site = resolved;
    if (nativeWatch) setLocationWatching(brokerId, site.key);
    if (!visible) return fail("hidden");
    if (stopped()) return fail("stopped");
    const geolocation = deps.geolocation();
    if (!geolocation) return fail("unavailable");

    if (request.watch) {
      if (!trusted && !watches.has(request.id) && watches.size - Number(watches.has(SESSION_WATCH)) >= LOCATION_MAX_WATCHES) return fail("unavailable");
      const previous = watches.get(request.id);
      const watch = {
        ...request,
        userInitiated,
        answered: previous?.navigation === request.navigation && (previous?.answered ?? false),
        awake: !!(previous?.awake && request.keepScreenAwake),
        sampling: false,
      };
      // A regular high-accuracy watch may already have permission but be
      // stationary. Don't wait for movement or duplicate a pending prompt.
      const canSample = navigating || (request.highAccuracy && [...watches.values()].some(w => w.answered));
      watches.set(request.id, watch);
      const running = nativeWatch;
      syncNativeWatch();
      // Joining guidance and group sharing in either order reuses one watch.
      // A stationary watch may stay silent, and Chromium can report a passing
      // error just before a move. Request a fresh first fix for the newcomer.
      if (request.navigation && !watch.answered && canSample && running && running === nativeWatch) {
        watch.sampling = true;
        const origin = deps.target()?.origin;
        const current = () => running === nativeWatch && !gone() && origin === deps.target()?.origin && visible && !stopped() &&
          watches.get(request.id) === watch && !watch.answered;
        geolocation.getCurrentPosition(position => {
          if (current()) deliver(position, undefined, new Set([watch]));
        }, error => {
          if (!current()) return;
          const code = locationErrorCode(error);
          if (code === "denied") { deps.onDenied?.(); endWatches(code); return; }
          // Both browser callbacks can report unavailable in the same GPS
          // update. Give the active watch one sample interval to deliver it.
          setTimeout(() => {
            if (!current()) return;
            watches.delete(request.id);
            post(buildLocationError(request.id, code));
            syncNativeWatch();
          }, 1250);
        }, { enableHighAccuracy: true, maximumAge: 0, timeout: 2500 });
      }
      return;
    }
    pendingLookups.set(request.id, hide);
    geolocation.getCurrentPosition(
      position => {
        if (!finish()) return;
        if (!visible) return fail("hidden");
        if (stopped()) return fail("stopped");
        deliver(position, request.id);
      },
      error => {
        if (!finish()) return;
        const code = locationErrorCode(error);
        if (code === "denied") deps.onDenied?.();
        fail(code);
      },
      { enableHighAccuracy: request.highAccuracy, timeout: LOCATION_TIMEOUT_MS, maximumAge: LOCATION_MAX_AGE_MS },
    );
  };

  // "Stop sharing location", wherever the person pressed it, ends this frame's watches.
  const unsubscribe = subscribeLocationSites(() => {
    if (site && watches.size > 0 && stopped()) endWatches("stopped");
  });

  return {
    watchSession(receive) {
      const target = deps.target();
      if (disposed || !target || sessionListener) {
        receive(buildLocationError(SESSION_WATCH, "unavailable"));
        return () => {};
      }
      // Some platforms stop sending watch callbacks while stationary. Once
      // permission is granted, ask for a new reading before a waiting member
      // goes stale. Never refresh the timestamp of a cached fix.
      let quiet: ReturnType<typeof setTimeout>;
      const current = () => {
        const destination = deps.target();
        return sessionListener === forward && visible && !disposed && !stopped() && nativeWatch
          && destination?.window === target.window && destination.origin === target.origin;
      };
      const sample = () => {
        if (!current()) return;
        const started = quiet;
        const registration = nativeWatch;
        // A quiet watch may also be guiding this person. Reuse the fresh reading
        // only for already active navigation, never for a new watch reusing its id.
        const recipients = new Set([...watches.values()].filter(watch =>
          watch.id === SESSION_WATCH || (watch.navigation && watch.highAccuracy && watch.answered)));
        deps.geolocation()?.getCurrentPosition(position => {
          if (current() && started === quiet && nativeWatch === registration) deliver(position, undefined, recipients);
        }, error => {
          if (!current() || started !== quiet) return;
          if (locationErrorCode(error) === "denied") { deps.onDenied?.(); endWatches("denied"); }
          else quiet = setTimeout(sample, 3000);
        }, { enableHighAccuracy: true, maximumAge: 0, timeout: 2500 });
      };
      const forward = (message: HostLocationMessage) => {
        clearTimeout(quiet);
        if (message.type === "location") quiet = setTimeout(sample, 3000);
        receive(message);
      };
      sessionListener = forward;
      void handleRequest({ id: SESSION_WATCH, watch: true, navigation: true, highAccuracy: true, keepScreenAwake: true }, target.window);
      return () => {
        if (sessionListener !== forward) return;
        clearTimeout(quiet);
        sessionListener = null;
        pendingLookups.delete(SESSION_WATCH);
        if (watches.delete(SESSION_WATCH)) syncNativeWatch();
      };
    },
    handleMessage(event) {
      const target = deps.target();
      if (disposed || !target || event.source !== target.window || event.origin !== target.origin) return false;
      const message = parseLocationMessage(event.data);
      if (!message) return false;
      if (message.type === "location-stop") {
        pendingLookups.delete(message.id);
        if (watches.delete(message.id)) syncNativeWatch();
        return true;
      }
      void handleRequest(message.request, target.window);
      return true;
    },
    setVisible(next) {
      if (visible === next) return;
      visible = next;
      if (!visible) {
        // Only personal watches can resume. One-shots cannot be cancelled
        // in the browser, so retire their ids before any later callback.
        const pending = [...pendingLookups.values()];
        pendingLookups.clear();
        watches.delete(SESSION_WATCH);
        for (const hide of pending) hide();
        if (sessionListener) post(buildLocationError(SESSION_WATCH, "hidden"));
      }
      syncNativeWatch();
    },
    stopAll(code) {
      generation += 1;
      pendingLookups.clear();
      endWatches(code ?? null);
      if (sessionListener) post(buildLocationStop(SESSION_WATCH));
    },
    siteChanged(next) {
      if (disposed || !site || !next || next.key === site.key) return;
      adoptLocationSite(next);
      site = next;
      recordedAt = null;
      if (watches.size === 0) return;
      if (stopped()) { endWatches("stopped"); return; }
      if (nativeWatch) setLocationWatching(brokerId, site.key);
    },
    recentPositions() {
      return recent.map(({ latitude, longitude }) => ({ latitude, longitude }));
    },
    forgetPositions() {
      recent = [];
    },
    dispose() {
      if (disposed) return;
      pendingLookups.clear();
      endWatches(null);
      sessionListener = null;
      disposed = true;
      unsubscribe();
    },
  };
}
