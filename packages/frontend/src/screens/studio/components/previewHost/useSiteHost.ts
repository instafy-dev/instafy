import { isAppForeground, subscribeForeground } from "../../../../mobile/appForeground";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { getSitePreview } from "../../../../services/runtimeController/previews";
import { HOST_MESSAGE_SOURCE, HOST_MESSAGE_VERSION, buildHostLayoutMessage, currentStudioTheme, isSiteEnvelope, parseSiteMessage } from "./hostMessages";
import { createLocationBroker, type LocationBroker } from "./locationBroker";
import { adoptLocationSite, locationSiteKey, useLocationSiteStatus, type LocationSiteMeta } from "./locationSites";
import { createNavigationScreenRequest } from "./navigationScreen";
import { usePreviewFollow } from "./usePreviewFollow";
import { useFollowAccount } from "./followStore";
import { useSiteAsks, type SiteAskHost } from "./useSiteAsks";
import { useFrameGesture } from "./frameGesture";
import type { PreviewActivity } from "./hostMessages";

const NO_ERROR = () => {};
/**
 * How long a page that said it draws itself after it loads may take to say
 * it has (`ready`) before the pane stops waiting: the map engine draws by then
 * or gives up itself.
 */
export const SITE_FIRST_DRAW_WAIT_MS = 15_000;
/**
 * How long after a fresh frame's first load the pane waits for its page to
 * answer the layout sent then: until it answers, whether it draws itself
 * later is not known, and the line going off for that moment showed as a
 * blink before it came back.
 */
export const SITE_LAYOUT_ANSWER_WAIT_MS = 250;

/** The preview record's title, port and path: what keys a site for location. */
export type SiteRecord = { title: string; port: number; path: string };
export type SiteMessageEvent = Pick<MessageEvent, "data" | "origin" | "source">;

/**
 * The host side of one preview pane's frame, for any site: the layout message
 * (sent on each load, when Studio's theme changes, and again when a site that
 * missed it first speaks), location, what the site says it supports, and
 * follow mode (docs/Follow-Mode.md). SitePreviewPane owns the frame, the
 * capability and the checks on where a message came from; it hands every
 * other message from its own frame here. A site that never answers is just a
 * page in a frame.
 *
 * Location (docs/Previews.md, "Location"): the frame may not use the browser's
 * geolocation. A site asks with `location-request`; this pane's broker
 * answers only its own frame while it is on screen, records which site got
 * it, and the bar shows 📍 for a site that received it. Follow mode never
 * shares a view or tap holding a position this frame received since it was
 * loaded fresh.
 *
 * Ask Octo (docs/Bound-Sites.md §2a, useSiteAsks): the layout says whether
 * this person may ask (`caps.ask`), and a site's `ask` becomes their own chat
 * message through `asks.send`, answered with `ask-status`.
 *
 * First draw: a page that draws itself after it loads lists "ready" in its
 * `layout-ack` and says `ready` once drawn. `drawing` is true from that
 * `layout-ack` until then (at most SITE_FIRST_DRAW_WAIT_MS), so the pane keeps
 * saying it is opening the site, with the page out of sight under its line
 * (`undrawn`), instead of an empty or half-drawn page. It waits
 * once each time the frame is loaded fresh (the press, Reload, a new
 * address), through the frame's load event: a `ready` said before that event
 * counts, the page's answer to the layout sent at that load is waited for (at
 * most SITE_LAYOUT_ANSWER_WAIT_MS), and a page that moves on inside the frame
 * after the first draw shows as it loads.
 */
export function useSiteHost({ frame, viewerUrl, frameKey, projectId, previewId, frameOnScreen, record, title = "", spaceName = null, asks = null, onError = NO_ERROR }: {
  frame: RefObject<HTMLIFrameElement | null>;
  /** The live capability address: messages go to its origin only. */
  viewerUrl: string | null;
  /** Changes when the pane reloads the frame. */
  frameKey: number;
  projectId: string;
  previewId: string;
  /** The frame is mounted, the session ready and the pane on screen. */
  frameOnScreen: boolean;
  /** From the pane's last health check; the broker fetches it itself when a site asks first. */
  record: SiteRecord | null;
  /** The preview's title (what Octo named it): an ask's message says "via" this, never the page's own title. */
  title?: string;
  /** The space's name, for the list of sites that received the person's location. */
  spaceName?: string | null;
  /** Ask Octo from the site (docs/Bound-Sites.md §2a); null where Studio takes no asks. */
  asks?: SiteAskHost | null;
  /** A follow-mode failure the pane shows. */
  onError?: (message: string) => void;
}) {
  const postToFrame = useCallback((message: unknown) => {
    const target = frame.current?.contentWindow;
    if (!target || !viewerUrl) return false;
    try { target.postMessage(message, new URL(viewerUrl).origin); return true; } catch { return false; }
  }, [frame, viewerUrl]);

  const [theme, setTheme] = useState(currentStudioTheme);
  useEffect(() => {
    if (typeof MutationObserver !== "function") return;
    const observer = new MutationObserver(() => setTheme(currentStudioTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer.disconnect();
  }, []);
  const [documentEpoch, setDocumentEpoch] = useState(0);
  const frameIdentity = `${viewerUrl ?? ""}:${frameKey}`;
  const documentKey = `${frameIdentity}:${documentEpoch}`;
  const { userGesture, navigationGesture } = useFrameGesture(frame, frameOnScreen, documentKey);
  // A private viewer can follow a peer without ever running a GPS watch.
  // Block outgoing channels before posting, including messages received in
  // the same turn. Only replacing the entire viewer clears this guard.
  const receivedGroup = useRef<string | null>(null);
  const [groupFrame, setGroupFrame] = useState<string | null>(null);
  const restricted = groupFrame === frameIdentity;
  const sendGroup = useCallback((message: unknown) => {
    receivedGroup.current = frameIdentity;
    setGroupFrame(frameIdentity);
    postToFrame(message);
  }, [frameIdentity, postToFrame]);
  const siteAsks = useSiteAsks({ host: restricted ? null : asks, projectId, previewId, siteTitle: record?.title ?? title,
    frameOnScreen: frameOnScreen && !restricted,
    documentKey, post: postToFrame, userGesture });
  const askCaps = siteAsks.caps;
  const sendLayout = useCallback(() => {
    postToFrame(buildHostLayoutMessage(theme, askCaps));
  }, [askCaps, postToFrame, theme]);
  const heardFromSite = useRef(false);
  /** Loads of the frame since it was loaded fresh (frameKey or capability changed). */
  const loadsSinceFresh = useRef(0);
  /** What the site's `layout-ack` listed ("view", "tap"); cleared with each new document. */
  const [supports, setSupports] = useState<readonly string[]>([]);
  const [activities, setActivities] = useState<PreviewActivity[]>([]);
  /**
   * The page listed "ready" in a `layout-ack` since the frame was loaded
   * fresh: it draws itself after it loads. Kept through the frame's load
   * event, so the pane's line does not go off between the load and the
   * page's answer to the layout sent then.
   */
  const [drawsLater, setDrawsLater] = useState(false);
  /**
   * The page said its first view is drawn since the frame was loaded fresh,
   * or the pane stopped waiting for it. Kept through the frame's load events:
   * a page can draw before its own load event fires (a picture or a font on
   * it still loading), and one that moves on inside the frame after it drew
   * shows as it loads.
   */
  const [drawn, setDrawn] = useState(false);
  const [pageTitle, setPageTitle] = useState<string | null>(null);
  /**
   * The frame's first page since it was loaded fresh has loaded and not said
   * anything since (at most SITE_LAYOUT_ANSWER_WAIT_MS).
   */
  const [answerDue, setAnswerDue] = useState(false);
  /** A document in this pane has drawn once: a later one draws again under "Loading…". */
  const [drawnOnce, setDrawnOnce] = useState(false);
  if (drawn && !drawnOnce) setDrawnOnce(true);
  /** Counts the frame's documents: a site that navigates must be told again that it presents. */
  const [frameLoads, setFrameLoads] = useState(0);
  const onFrameLoad = useCallback((closeGroup: () => void) => {
    heardFromSite.current = false;
    loadsSinceFresh.current += 1;
    // Its answer to the layout sent below says whether it draws later.
    if (loadsSinceFresh.current === 1) setAnswerDue(true);
    setFrameLoads(count => count + 1);
    // The site moved to another page inside the frame: that page did not ask, so this
    // frame's watches and pending answers end. The first load is left alone, since the
    // site's scripts may have asked before it fired. Positions are kept: the new page
    // may still hold them (in its URL), so a shared view must still keep them out.
    if (loadsSinceFresh.current > 1) {
      // Detach pending reads before the new same-origin document can receive
      // any peer fixes. An early ack belongs to the first load itself.
      closeGroup();
      setSupports([]);
      setActivities([]);
      broker.current?.stopAll();
      setPageTitle(null);
      setDocumentEpoch(value => value + 1);
    }
    sendLayout();
  }, [sendLayout]);

  // Location: one broker per pane, answering only this frame while it is on screen.
  const [locationToast, setLocationToast] = useState(false);
  const [navigation, setNavigation] = useState<"expanded" | "inline" | null>(null);
  /** A site asked and Instafy itself may not use location: Studio says where to turn it on. */
  const [locationBlocked, setLocationBlocked] = useState(false);
  const [fetchedRecord, setFetchedRecord] = useState<SiteRecord | null>(null);
  const siteRecord = record ?? fetchedRecord;
  const siteKey = siteRecord ? locationSiteKey({ projectId, ...siteRecord }) : null;
  const locationSite: LocationSiteMeta | null = useMemo(
    () => siteKey && siteRecord ? { key: siteKey, projectId, title: siteRecord.title, space: spaceName, previewId } : null,
    // The record's fields, not its identity: a health check returns a new object each time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [previewId, projectId, siteKey, siteRecord?.title, spaceName],
  );
  const locationSiteRef = useRef(locationSite);
  locationSiteRef.current = locationSite;
  const spaceNameRef = useRef(spaceName);
  spaceNameRef.current = spaceName;
  const frameOnScreenRef = useRef(frameOnScreen);
  frameOnScreenRef.current = frameOnScreen;
  const locationVisible = useCallback(() => frameOnScreenRef.current && isAppForeground(), []);
  const viewerUrlRef = useRef(viewerUrl);
  viewerUrlRef.current = viewerUrl;
  const broker = useRef<LocationBroker | null>(null);
  useEffect(() => {
    let alive = true;
    const created = createLocationBroker({
      onKeepScreenAwake: createNavigationScreenRequest(),
      userGesture: navigationGesture,
      onNavigationChange: next => {
        if (alive) setNavigation(next ? next.userInitiated ? "expanded" : "inline" : null);
      },
      geolocation: () => typeof navigator !== "undefined" && navigator.geolocation ? navigator.geolocation : null,
      target: () => {
        const target = frame.current?.contentWindow;
        const url = viewerUrlRef.current;
        if (!target || !url) return null;
        try { return { window: target, origin: new URL(url).origin }; } catch { return null; }
      },
      visible: locationVisible,
      site: async () => {
        if (locationSiteRef.current) return locationSiteRef.current;
        // A site that asks before the pane's first health check: read the record once.
        const preview = await getSitePreview(projectId, previewId);
        if (!alive) return null;
        const next = { title: preview.title, port: preview.port, path: preview.path };
        setFetchedRecord(next);
        return { key: locationSiteKey({ projectId, ...next }), projectId, title: next.title, space: spaceNameRef.current, previewId };
      },
      onFirstDelivery: () => { if (alive) setLocationToast(true); },
      onDenied: () => { if (alive) setLocationBlocked(true); },
    });
    broker.current = created;
    return () => { alive = false; created.dispose(); if (broker.current === created) broker.current = null; };
  }, [frame, previewId, projectId, navigationGesture, locationVisible]);
  useEffect(() => {
    // Locking the phone or switching apps needn't change Studio's selected tab.
    const sync = (event?: Event) => {
      // A restored page remints the viewer. Never restart its old GPS.
      if (event?.type === "pageshow" && (event as PageTransitionEvent).persisted) broker.current?.stopAll();
      const visible = locationVisible();
      broker.current?.setVisible(visible);
      if (!visible) { setLocationToast(false); setLocationBlocked(false); }
    };
    sync();
    return subscribeForeground(sync);
  }, [frameOnScreen, locationVisible]);
  // The agent renamed the preview or changed its path: same site, so its record, stop, 📍 and running watches follow it.
  useEffect(() => {
    if (!locationSite) return;
    adoptLocationSite(locationSite);
    broker.current?.siteChanged(locationSite);
  }, [locationSite]);
  // A new document in the frame (Reload, a new capability) did not ask: its watches end, and what it held is gone.
  useEffect(() => {
    loadsSinceFresh.current = 0;
    heardFromSite.current = false;
    return () => { broker.current?.stopAll(); broker.current?.forgetPositions(); setSupports([]); setActivities([]); setDrawsLater(false); setDrawn(false); setPageTitle(null); setAnswerDue(false); };
  }, [frameKey, viewerUrl]);
  // The initial blank frame still has Studio's origin. Send changes only after
  // the viewer has loaded or sent its first message from the expected origin.
  useEffect(() => {
    if (loadsSinceFresh.current || heardFromSite.current) sendLayout();
  }, [sendLayout]);
  const locationStatus = useLocationSiteStatus(siteKey);

  const selfId = useFollowAccount();
  const follow = usePreviewFollow({
    projectId,
    previewId,
    feedbackBlocked: Boolean(siteAsks.confirm || locationBlocked || (locationToast && locationSite && !locationStatus.stopped)),
    frameOnScreen,
    postToFrame,
    supportsView: !restricted && supports.includes("view"),
    supportsTap: !restricted && supports.includes("tap"),
    documentKey: `${viewerUrl ?? ""}:${frameKey}:${frameLoads}`,
    // The location guard: positions this frame received since it was loaded fresh.
    recentPositions: () => broker.current?.recentPositions() ?? [],
    frameElement: () => frame.current,
    selfId,
    onError,
  });
  const followSiteEvent = useRef(follow.handleSiteEvent);
  followSiteEvent.current = follow.handleSiteEvent;
  const askEvent = useRef(siteAsks);
  askEvent.current = siteAsks;

  /** One message from this pane's frame at the viewer's origin (the pane checked both). True when it was read. */
  const handleSiteMessage = useCallback((event: SiteMessageEvent): boolean => {
    if (broker.current?.handleMessage(event)) return true;
    if (!isSiteEnvelope(event.data)) return false;
    // A site whose bridge starts after the frame's load event missed the first layout message.
    if (!heardFromSite.current) { heardFromSite.current = true; sendLayout(); }
    setAnswerDue(false);
    const parsed = parseSiteMessage(event.data);
    if (parsed) {
      // Within one document what a site supports only grows.
      if (parsed.type === "layout-ack") {
        if (parsed.activities) setActivities(parsed.activities);
        setSupports(current => parsed.supports.every(name => current.includes(name)) ? current : [...new Set([...current, ...parsed.supports])]);
        if (parsed.supports.includes("ready")) setDrawsLater(true);
      }
      if (parsed.type === "ready") {
        // One display hint per document. A page may draw before its first load event.
        const name = parsed.pageTitle;
        if (name && receivedGroup.current !== frameIdentity) setPageTitle(current => current ?? name);
        setDrawn(true);
        return true;
      }
      if (receivedGroup.current === frameIdentity && (parsed.type === "view" || parsed.type === "tap" || parsed.type === "ask")) return true;
      if (parsed.type === "ask") { askEvent.current.handleAsk(parsed.ask); return true; }
      if (parsed.type === "ask-invalid") { askEvent.current.handleInvalid(parsed.id); return true; }
      followSiteEvent.current(parsed);
    }
    return true;
  }, [sendLayout, frameIdentity]);

  // A page that said it draws itself after it loads, and has not said it has;
  // or a fresh frame's first page that has not answered since its load yet.
  const drawing = (drawsLater || answerDue) && !drawn;
  useEffect(() => {
    if (!drawsLater || drawn) return;
    const timer = window.setTimeout(() => setDrawn(true), SITE_FIRST_DRAW_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [drawsLater, drawn]);
  useEffect(() => {
    if (!answerDue) return;
    const timer = window.setTimeout(() => setAnswerDue(false), SITE_LAYOUT_ANSWER_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [answerDue]);

  const reloadInPlace = useCallback(() => frameOnScreen && supports.includes("reload") && postToFrame({
    source: HOST_MESSAGE_SOURCE, v: HOST_MESSAGE_VERSION, type: "command", command: { name: "reload", args: {} },
  }), [frameOnScreen, postToFrame, supports]);

  return {
    onFrameLoad,
    postToFrame,
    userGesture,
    reloadInPlace,
    handleSiteMessage,
    pageTitle,
    /**
     * The page is drawing its first view: it said it draws after it loads,
     * and has not said it has (or a fresh frame's first page has not
     * answered since its load yet).
     */
    drawing,
    /**
     * The page said it draws its first view after it loads and has not said
     * it has: what it shows meanwhile (its own placeholder rows, or nothing)
     * stays under the pane's line, so the line is the one loading signal.
     */
    undrawn: drawsLater && !drawn,
    drawnOnce,
    follow,
    /** An ask waiting for the person's confirm in Studio's own strip (the intent said `confirm: true`). */
    askConfirm: siteAsks.confirm,
    supports,
    supportsView: !restricted && supports.includes("view"),
    group: { supported: supports.includes("shared-location"), activities, userId: selfId, documentKey,
      broker, post: sendGroup },
    location: {
      navigation,
      setNavigationExpanded: (expanded: boolean) => setNavigation(current =>
        current === null ? null : expanded ? "expanded" : "inline"),
      site: locationSite,
      status: locationStatus,
      toast: locationToast && Boolean(locationSite) && !locationStatus.stopped,
      dismissToast: () => setLocationToast(false),
      blocked: locationBlocked,
      dismissBlocked: () => setLocationBlocked(false),
      /**
       * Positions this frame received since it was loaded fresh. Anything that
       * shares what this pane shows with other people must keep
       * them out while this is true.
       */
      hasPositions: () => receivedGroup.current === frameIdentity || (broker.current?.recentPositions().length ?? 0) > 0,
    },
  };
}
