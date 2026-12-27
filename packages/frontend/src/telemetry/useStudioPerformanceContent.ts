import { useCallback, useLayoutEffect } from "react";
import { studioPerformance, type StudioVisibleContent } from "./studioPerformance";

/** Track the real indicator, including clipping, separately from readiness. */
export function useStudioOpeningStatus(
  { projectId, organizationId, conversationId }: Pick<StudioVisibleContent, "projectId" | "organizationId" | "conversationId">,
  enabled: boolean,
  surface: "conversation" | "panel" = "conversation",
) {
  return useCallback((node: HTMLElement | null) => {
    if (!node || !enabled || typeof IntersectionObserver === "undefined") return;
    const shown = studioPerformance.observeLoading({ projectId, organizationId, conversationId }, surface === "panel");
    if (!shown) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || !entry.intersectionRatio || !node.isConnected ||
          node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return;
      shown();
      observer.disconnect();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [conversationId, enabled, organizationId, projectId, surface]);
}

/** Record after a committed destination has had a paint opportunity. */
export function useStudioPerformanceContent(
  content: StudioVisibleContent,
  enabled = true,
  surface: "conversation" | "panel" = "conversation",
) {
  const { projectId, organizationId, conversationId, messageCount, loading, error } = content;
  // Layout cleanup also runs when Suspense hides resolved content again.
  useLayoutEffect(() => {
    if (!enabled) return;
    const complete = surface === "panel"
      ? studioPerformance.observePanel({ projectId, organizationId, loading, error })
      : studioPerformance.observe({ projectId, organizationId, conversationId, messageCount, loading, error });
    if (!complete) return;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(complete); });
    return () => cancelAnimationFrame(frame);
  }, [conversationId, enabled, error, loading, messageCount, organizationId, projectId, surface]);
}
