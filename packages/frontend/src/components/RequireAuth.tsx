import { parseNotificationClickUrl } from "../notifications/notificationContract";
import { type ReactNode, useLayoutEffect } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { isCurrentAccountSelected } from "../auth/accountSlots";
import { useAuth } from "../providers/AuthProvider";
import { EntryLoadingScreen } from "./EntryLoadingScreen";

// Switching logins replaces the document, but earlier entries still exist.
// Mark only the current Router entry. A fresh link has no owner and still goes
// through the usual access checks. History can discard a route, never sign in.
function useOtherAccountVisit({ pathname, key }: ReturnType<typeof useLocation>, userId: string | undefined) {
  const studio = /^\/studio\/?$/i.test(pathname);
  const state = typeof window !== "undefined" ? window.history.state : null;
  const owner = studio && (state?.key ?? "default") === key ? state?.instafyStudioOwner : null;
  useLayoutEffect(() => {
    if (!studio || !userId) return;
    const entry = window.history.state;
    if ((entry?.key ?? "default") !== key || !Number.isSafeInteger(entry?.idx) || entry.instafyStudioOwner) return;
    try {
      window.history.replaceState({ ...entry, instafyStudioOwner: userId }, "");
    } catch {
      // Some embedded browsers restrict history writes.
    }
  }, [key, studio, userId]);
  useLayoutEffect(() => {
    if (!studio) return;
    // A cached document can resume without running the auth boundary again.
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted && !isCurrentAccountSelected()) window.location.replace("/studio");
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, [studio]);
  return typeof owner === "string" && owner !== userId;
}

export function RequireAuth({ children, pending }: { children: ReactNode; pending?: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  const otherAccountVisit = useOtherAccountVisit(location, loading ? undefined : user?.id);

  if (loading) {
    return pending ?? <EntryLoadingScreen />;
  }

  if (!user) {
    const redirectTarget = otherAccountVisit ? "/studio" : `${location.pathname}${location.search}`;
    const params = new URLSearchParams();
    params.set("redirect", redirectTarget);
    return <Navigate to={`/login?${params.toString()}`} replace />;
  }

  // A notification clicked before login may belong to a different remembered
  // account. Reject it before Studio/providers can consume project/report IDs.
  const notificationClick = parseNotificationClickUrl(`${location.pathname}${location.search}`);
  if (otherAccountVisit || (notificationClick && notificationClick.accountId !== user.id)) {
    return <Navigate to="/studio" replace />;
  }

  return <>{children}</>;
}
