import { ariaHideOutside } from "@react-aria/overlays";
import { MapPin, NavArrowLeft } from "iconoir-react";
import { useLayoutEffect, type RefObject } from "react";
import { Button } from "../../../../components/Button";
import { useNativeBackButtonAction } from "../../../../native/useNativeBackButtonAction";
import { locationMarkerLabel } from "./PreviewLocation";
import { setLocationStopped, type LocationSiteMeta } from "./locationSites";
import type { PreviewFeedbackTiming } from "./usePreviewFeedbackTimer";

/** Persistent Studio controls outside the site. Leave the iframe in place so its GPS watch survives. */
export function NavigationBar({ pane, site, onExit, group }: {
  pane: RefObject<HTMLDivElement | null>;
  site: LocationSiteMeta;
  onExit: () => void;
  group?: {
    label: string; canStart: boolean; expanded: boolean; toggle: () => void; pause?: () => void;
    reconnectMessage: string | null;
    interruption?: { text: string; testId: string; timing: PreviewFeedbackTiming } | null;
  };
}) {
  useNativeBackButtonAction(true, group?.expanded ? group.toggle : onExit);
  useLayoutEffect(() => {
    const root = pane.current;
    if (!root) return;
    const frame = root.querySelector("iframe");
    const restore = ariaHideOutside([root], { shouldUseInert: true });
    // Announce the dialog without putting a keyboard ring on a button after a touch.
    root.focus({ preventScroll: true });
    return () => {
      restore();
      if (root.contains(document.activeElement)) frame?.focus({ preventScroll: true });
    };
  }, [pane]);

  return (
    <div className="flex min-h-11 shrink-0 items-center gap-1 border-b border-black/10 pl-[max(4px,var(--instafy-safe-area-inset-left))] pr-[max(4px,var(--instafy-safe-area-inset-right))] dark:border-white/10"
      data-testid="site-navigation-bar" ref={group?.interruption?.timing.ref}>
      <span className="sr-only" role="status" aria-live="polite" data-testid={group?.interruption?.testId}>
        {group?.interruption?.text ?? (!group?.expanded && group?.reconnectMessage)}
      </span>
      <Button variant="ghost" size="sm" className="h-11 shrink-0 gap-0.5 px-2"
        aria-label="Back to Studio" data-testid="site-navigation-back" onPress={onExit}>
        <NavArrowLeft className="h-4 w-4" aria-hidden="true" />Studio
      </Button>
      {group ? <Button variant="ghost" size="sm" className="h-11 min-w-0 flex-1 flex-col gap-0 px-1 py-0 text-xs leading-4"
        aria-label={group.canStart ? `${group.label} · ${site.title}` : undefined}
        data-testid="preview-session-manage" aria-expanded={group.expanded} onPress={group.toggle}>
        <span className="block w-full text-center text-xs leading-4">
          <span className="block truncate">{site.title}</span>
          <span className="block truncate text-primary-700 dark:text-primary-300">{group.label}</span>
        </span>
      </Button> : <div role="status" className="min-w-0 flex-1 text-center text-xs leading-4">
        <span className="sr-only">{locationMarkerLabel(site.title)}</span>
        <div aria-hidden="true" className="truncate font-medium">{site.title}</div>
        <div aria-hidden="true" className="flex items-center justify-center gap-1 text-secondary-700 dark:text-secondary-300">
          <MapPin className="h-3.5 w-3.5 shrink-0" /> Sharing location
        </div>
      </div>}
      {group?.pause ? <Button variant="ghost" size="sm" className="h-11 shrink-0 px-2" tone="danger"
        data-testid="preview-session-pause" onPress={group.pause}>Pause sharing</Button>
      : <Button variant="ghost" size="sm" className="h-11 shrink-0 px-2" tone="danger"
        aria-label={group ? `Stop GPS for ${site.title}` : `Stop sharing location with ${site.title}`} data-testid="site-navigation-stop"
        onPress={() => setLocationStopped(site, true)}>{group ? "Stop GPS" : "Stop sharing"}</Button>}
    </div>
  );
}
