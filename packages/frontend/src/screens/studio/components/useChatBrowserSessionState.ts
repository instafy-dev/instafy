import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BUG_REPORT_DIALOG_STATE_EVENT, type BugReportDialogStateDetail } from "./bugReportEvents";

type UseChatBrowserSessionStateOptions = {
  currentUserId: string | null;
  activeConversationControllerId: string | null;
  activeConversationId: string | null;
  activeProjectId: string | null;
  effectiveRuntimeId: string | null;
  preferredRuntimeId: string | null;
  refreshRuntimeStatuses: () => Promise<unknown> | void;
  setSessionRuntimeOverride: (runtimeId: string | null) => void;
};

function sanitizeRuntimeId(runtimeId: string | null | undefined): string | null {
  if (typeof runtimeId !== "string") {
    return null;
  }
  const trimmed = runtimeId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const BROWSER_SESSION_STORES = ["sessionStorage", "localStorage"] as const;

/**
 * Saves that the person closed a chat's Browser view, keeping the machine the
 * browser is on for its next open. Written at once rather than by the effect
 * that saves this hook's state, so a close from the conversation's view bar
 * holds while the chat's panel is not on screen (one of its own tabs is).
 */
function saveClosedBrowserView(storageKey: string) {
  let saved: { runtimeId?: unknown; exactRuntimeId?: unknown } = {};
  for (const storage of BROWSER_SESSION_STORES) {
    try {
      const raw = window[storage].getItem(storageKey);
      if (raw === null) continue;
      saved = JSON.parse(raw) ?? {};
      break;
    } catch { /* Try the other store. */ }
  }
  const value = JSON.stringify({
    open: false,
    runtimeId: typeof saved.runtimeId === "string" ? saved.runtimeId : null,
    exactRuntimeId: typeof saved.exactRuntimeId === "string" ? saved.exactRuntimeId : null,
    closed: true,
  });
  for (const storage of BROWSER_SESSION_STORES) {
    try { window[storage].setItem(storageKey, value); } catch { /* Storage may be unavailable. */ }
  }
}

export function useChatBrowserSessionState({
  currentUserId,
  activeConversationControllerId,
  activeConversationId,
  activeProjectId,
  effectiveRuntimeId,
  preferredRuntimeId,
  refreshRuntimeStatuses,
  setSessionRuntimeOverride,
}: UseChatBrowserSessionStateOptions) {
  const [browserSessionOpen, setBrowserSessionOpen] = useState(false);
  // The person closed this chat's Browser view (closeBrowserView): it stays
  // closed, with a machine bound to it too, until the browser opens again.
  const [browserViewClosed, setBrowserViewClosed] = useState(false);
  const [browserSessionRuntimeId, setBrowserSessionRuntimeId] = useState<string | null>(null);
  const [exactBrowserRuntimeId, setExactBrowserRuntimeId] = useState<string | null>(null);
  // The storage scope in which the browser was last opened by an action in
  // this page (a press, a link, a card), not restored from storage. A restored
  // open never starts the space's machine by itself.
  const [openedInPageKey, setOpenedInPageKey] = useState<string | null>(null);
  const browserSessionStateStorageKey = useMemo(() => {
    if (!currentUserId || !activeProjectId || !activeConversationId) {
      return null;
    }
    return `instafy:browser-session:${currentUserId}:${activeProjectId}:${activeConversationId}`;
  }, [activeConversationId, activeProjectId, currentUserId]);
  const currentIdentityRef = useRef(browserSessionStateStorageKey);
  currentIdentityRef.current = browserSessionStateStorageKey;
  const browserSessionStateLoadedKeyRef = useRef<string | null>(null);
  const browserSessionStateScopeKeyRef = useRef<string | null>(null);
  const browserSessionStateDirtyRef = useRef(false);
  const [hydratedStorageKey, setHydratedStorageKey] = useState<string | null>(null);
  const browserSessionStateHydrated = Boolean(browserSessionStateStorageKey && hydratedStorageKey === browserSessionStateStorageKey);

  useLayoutEffect(() => {
    if (browserSessionStateScopeKeyRef.current === browserSessionStateStorageKey) {
      return;
    }
    browserSessionStateScopeKeyRef.current = browserSessionStateStorageKey;
    browserSessionStateLoadedKeyRef.current = null;
    browserSessionStateDirtyRef.current = false;
    setBrowserSessionRuntimeId(null);
    setExactBrowserRuntimeId(null);
    setBrowserSessionOpen(false);
    setBrowserViewClosed(false);
    setOpenedInPageKey(null);
    setHydratedStorageKey(null);
  }, [browserSessionStateStorageKey]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (!browserSessionStateStorageKey) {
      browserSessionStateLoadedKeyRef.current = null;
      setBrowserSessionRuntimeId(null);
      setExactBrowserRuntimeId(null);
      setBrowserSessionOpen(false);
      setBrowserViewClosed(false);
      setHydratedStorageKey(null);
      return;
    }
    if (browserSessionStateLoadedKeyRef.current === browserSessionStateStorageKey) {
      setHydratedStorageKey(browserSessionStateStorageKey);
      return;
    }
    browserSessionStateLoadedKeyRef.current = browserSessionStateStorageKey;
    try {
      // Keep a live tab's selection, but recover the last known binding after
      // the tab/app has closed. These are identifiers only, never cookies or URL
      // snapshots. The controller still verifies availability and access.
      let raw: string | null = null;
      for (const storage of BROWSER_SESSION_STORES) {
        try { raw = window[storage].getItem(browserSessionStateStorageKey); } catch { /* Try the other store. */ }
        if (raw !== null) break;
      }
      if (!raw) {
        setBrowserSessionRuntimeId(null);
        setExactBrowserRuntimeId(null);
        setBrowserSessionOpen(false);
        setBrowserViewClosed(false);
        setHydratedStorageKey(browserSessionStateStorageKey);
        return;
      }
      const parsed = JSON.parse(raw) as {
        open?: unknown;
        closed?: unknown;
        runtimeId?: unknown;
        exactRuntimeId?: unknown;
      };
      const open = typeof parsed?.open === "boolean" ? parsed.open : false;
      // A view the person closed stays closed after a reload or in a new
      // window, its machine kept for the next open.
      const closed = !open && parsed?.closed === true;
      const runtimeId =
        typeof parsed?.runtimeId === "string" && parsed.runtimeId.trim().length > 0
          ? parsed.runtimeId.trim()
          : null;
      setBrowserSessionRuntimeId(runtimeId);
      setExactBrowserRuntimeId(parsed.exactRuntimeId === runtimeId ? runtimeId : null);
      setBrowserSessionOpen(open || (Boolean(runtimeId) && !closed));
      setBrowserViewClosed(closed);
      setHydratedStorageKey(browserSessionStateStorageKey);
    } catch {
      setBrowserSessionRuntimeId(null);
      setExactBrowserRuntimeId(null);
      setBrowserSessionOpen(false);
      setBrowserViewClosed(false);
      setHydratedStorageKey(browserSessionStateStorageKey);
    }
  }, [browserSessionStateStorageKey]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !browserSessionStateStorageKey ||
      !browserSessionStateHydrated ||
      !browserSessionStateDirtyRef.current
    ) {
      return;
    }
    const value = JSON.stringify({
      open: browserSessionOpen,
      runtimeId: browserSessionRuntimeId,
      exactRuntimeId: exactBrowserRuntimeId,
      ...(browserViewClosed ? { closed: true } : {}),
    });
    for (const storage of BROWSER_SESSION_STORES) {
      try { window[storage].setItem(browserSessionStateStorageKey, value); } catch { /* Storage may be unavailable. */ }
    }
  }, [browserSessionOpen, browserSessionRuntimeId, browserViewClosed, exactBrowserRuntimeId, browserSessionStateHydrated, browserSessionStateStorageKey]);

  const resolvedBrowserRuntimeId = browserSessionStateHydrated ? browserSessionRuntimeId : null;
  const preferredBrowserRuntimeId =
    resolvedBrowserRuntimeId ?? effectiveRuntimeId ?? preferredRuntimeId ?? null;
  // A browser that is not open but still has a machine keeps its tab, which
  // opens it again; a view the person closed has none.
  const hasHiddenBrowserSession = !browserSessionOpen && !browserViewClosed && Boolean(resolvedBrowserRuntimeId);
  const [browserSessionExpandRequestToken, setBrowserSessionExpandRequestToken] = useState(0);
  const browserSessionReopenAfterBugReportRef = useRef(false);

  const openBrowserSession = useCallback((runtimeId: string | null) => {
    if (!browserSessionStateStorageKey || currentIdentityRef.current !== browserSessionStateStorageKey) return;
    browserSessionStateDirtyRef.current = true;
    const sanitizedRuntimeId = sanitizeRuntimeId(runtimeId);
    if (sanitizedRuntimeId) {
      setBrowserSessionRuntimeId(sanitizedRuntimeId);
      setExactBrowserRuntimeId((current) => current === sanitizedRuntimeId ? current : null);
    }
    setBrowserSessionOpen(true);
    setBrowserViewClosed(false);
    setOpenedInPageKey(browserSessionStateStorageKey);
    setBrowserSessionExpandRequestToken((current) => current + 1);
  }, [browserSessionStateStorageKey]);

  /**
   * Opens the browser on exactly this machine. It comes on screen too, unless
   * `show` is false: Studio opening it by itself for a card leaves the person
   * in Chat, where the reading line and the Browser tab's dot show it working.
   */
  const resumeBrowserSession = useCallback((runtimeId: string, options: { show?: boolean } = {}) => {
    if (!browserSessionStateStorageKey || currentIdentityRef.current !== browserSessionStateStorageKey) return;
    const normalized = sanitizeRuntimeId(runtimeId);
    if (!normalized) return;
    browserSessionStateDirtyRef.current = true;
    setBrowserSessionRuntimeId(normalized);
    setExactBrowserRuntimeId(normalized);
    setBrowserSessionOpen(true);
    setBrowserViewClosed(false);
    setOpenedInPageKey(browserSessionStateStorageKey);
    if (options.show !== false) setBrowserSessionExpandRequestToken((current) => current + 1);
  }, [browserSessionStateStorageKey]);

  const handleBrowserSessionOpenChange = useCallback((open: boolean) => {
    if (!browserSessionStateStorageKey || currentIdentityRef.current !== browserSessionStateStorageKey) return;
    browserSessionStateDirtyRef.current = true;
    setBrowserSessionOpen(open);
    if (open) setBrowserViewClosed(false);
    setOpenedInPageKey(open ? browserSessionStateStorageKey : null);
  }, [browserSessionStateStorageKey]);

  /**
   * The person closes this chat's Browser view: its tab goes away and this
   * page stops showing the browser. Only the view closes. The browser, its
   * pages and any turn running in it go on as they are, and its machine stays
   * bound for the next open. It stays closed, after a reload or in a new
   * window too, until the browser is opened here again.
   */
  const closeBrowserView = useCallback(() => {
    if (!browserSessionStateStorageKey || currentIdentityRef.current !== browserSessionStateStorageKey) return;
    browserSessionStateDirtyRef.current = true;
    setBrowserSessionOpen(false);
    setBrowserViewClosed(true);
    setOpenedInPageKey(null);
    saveClosedBrowserView(browserSessionStateStorageKey);
  }, [browserSessionStateStorageKey]);

  const requestBrowserSessionExpand = useCallback(() => {
    setBrowserSessionExpandRequestToken((current) => current + 1);
  }, []);

  const handleToggleBrowserSession = useCallback(() => {
    if (hasHiddenBrowserSession || !browserSessionOpen) {
      openBrowserSession(resolvedBrowserRuntimeId ?? preferredBrowserRuntimeId);
      return;
    }
    handleBrowserSessionOpenChange(false);
  }, [
    browserSessionOpen,
    handleBrowserSessionOpenChange,
    hasHiddenBrowserSession,
    openBrowserSession,
    preferredBrowserRuntimeId,
    resolvedBrowserRuntimeId,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleBugReportDialogState = (event: Event) => {
      const detail = (event as CustomEvent<BugReportDialogStateDetail>).detail;
      if (!detail || typeof detail.open !== "boolean") {
        return;
      }
      if (detail.open) {
        if (browserSessionOpen) {
          browserSessionReopenAfterBugReportRef.current = true;
          handleBrowserSessionOpenChange(false);
        }
        return;
      }
      if (!browserSessionReopenAfterBugReportRef.current) {
        return;
      }
      browserSessionReopenAfterBugReportRef.current = false;
      openBrowserSession(resolvedBrowserRuntimeId ?? preferredBrowserRuntimeId);
    };
    window.addEventListener(BUG_REPORT_DIALOG_STATE_EVENT, handleBugReportDialogState as EventListener);
    return () => {
      window.removeEventListener(BUG_REPORT_DIALOG_STATE_EVENT, handleBugReportDialogState as EventListener);
    };
  }, [
    browserSessionOpen,
    handleBrowserSessionOpenChange,
    openBrowserSession,
    preferredBrowserRuntimeId,
    resolvedBrowserRuntimeId,
  ]);

  const handleHiddenBrowserSessionUnavailable = useCallback(() => {
    if (!hasHiddenBrowserSession || !browserSessionStateStorageKey || currentIdentityRef.current !== browserSessionStateStorageKey) {
      return;
    }
    // Hidden polling already suspends on unavailability, including transient
    // gateway errors. Keep confirmed intent so reopening retries this browser
    // or offers explicit replacement instead of silently choosing another one.
    if (!exactBrowserRuntimeId) {
      browserSessionStateDirtyRef.current = true;
      setBrowserSessionRuntimeId(null);
      setExactBrowserRuntimeId(null);
      setBrowserSessionOpen(false);
    }
    void refreshRuntimeStatuses();
  }, [browserSessionStateStorageKey, exactBrowserRuntimeId, hasHiddenBrowserSession, refreshRuntimeStatuses]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as {
        args?: unknown[];
        runtimeId?: unknown;
        conversationLocalId?: unknown;
        conversationControllerId?: unknown;
      } | null;
      const conversationLocalIdFromDetail =
        typeof detail?.conversationLocalId === "string" ? detail.conversationLocalId.trim() : "";
      const conversationControllerIdFromDetail =
        typeof detail?.conversationControllerId === "string" ? detail.conversationControllerId.trim() : "";
      const activeControllerId = (activeConversationControllerId ?? "").trim();
      if (conversationLocalIdFromDetail && conversationLocalIdFromDetail !== (activeConversationId ?? "")) {
        return;
      }
      if (conversationControllerIdFromDetail && conversationControllerIdFromDetail !== activeControllerId) {
        return;
      }
      const args = Array.isArray(detail?.args) ? detail.args : [];
      const runtimeIdFromArgs = typeof args[0] === "string" ? args[0].trim() : "";
      const runtimeIdFromDetail = typeof detail?.runtimeId === "string" ? detail.runtimeId.trim() : "";
      const runtimeId = runtimeIdFromArgs || runtimeIdFromDetail;
      if (runtimeId) resumeBrowserSession(runtimeId);
      else openBrowserSession(null);
    };
    window.addEventListener("instafy:browser-open", handler);
    return () => {
      window.removeEventListener("instafy:browser-open", handler);
    };
  }, [activeConversationControllerId, activeConversationId, openBrowserSession, resumeBrowserSession]);

  const handleBrowserRuntimeIdResolved = useCallback(
    (runtimeId: string | null) => {
      if (!browserSessionStateStorageKey || currentIdentityRef.current !== browserSessionStateStorageKey) return;
      browserSessionStateDirtyRef.current = true;
      const sanitizedRuntimeId = sanitizeRuntimeId(runtimeId);
      setBrowserSessionRuntimeId(sanitizedRuntimeId);
      setExactBrowserRuntimeId(sanitizedRuntimeId);
      setSessionRuntimeOverride(sanitizedRuntimeId);
    },
    [browserSessionStateStorageKey, setSessionRuntimeOverride],
  );

  return {
    browserSessionOpen,
    browserSessionStateHydrated: Boolean(browserSessionStateStorageKey) && browserSessionStateHydrated &&
      browserSessionStateLoadedKeyRef.current === browserSessionStateStorageKey &&
      browserSessionStateScopeKeyRef.current === browserSessionStateStorageKey,
    exactBrowserRuntimeId: browserSessionStateHydrated ? exactBrowserRuntimeId : null,
    browserSessionOpenedInPage: browserSessionOpen &&
      openedInPageKey !== null && openedInPageKey === browserSessionStateStorageKey,
    browserSessionExpandRequestToken,
    browserViewClosed,
    closeBrowserView,
    handleBrowserRuntimeIdResolved,
    handleBrowserSessionOpenChange,
    handleHiddenBrowserSessionUnavailable,
    handleToggleBrowserSession,
    hasHiddenBrowserSession,
    openBrowserSession,
    resumeBrowserSession,
    preferredBrowserRuntimeId,
    requestBrowserSessionExpand,
    resolvedBrowserRuntimeId,
  };
}
