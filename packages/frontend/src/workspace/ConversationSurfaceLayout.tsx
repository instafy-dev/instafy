import { useCallback, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { ChatBubble, NavArrowLeft, NavArrowRight, ViewColumns3 } from "iconoir-react";
import { IconButton } from "../components/Button";
import { ResizablePanels } from "../components/ResizablePanels";
import { HorizontalTabStrip } from "../components/tabs/HorizontalTabStrip";
import { TabLabel, TabCloseButton, tabItemStyles, tabTriggerStyles } from "../components/tabs/TabPresentation";
import { FileViewLabel } from "./FileViewLabel";
import { useToastClearanceRef } from "../status/toastClearance";
import { DARK_DIVIDER_BORDER_CLASS, DARK_PANEL_BG_CLASS } from "../theme/darkSurfaces";

export type ConversationSurface = {
  id: string;
  label: string;
  title?: string;
  panelId: string;
  icon?: ReactNode;
  dirty?: boolean;
  attention?: ReactNode;
  /** What `attention` means to a screen reader; defaults to "approval needed". */
  attentionLabel?: string;
  /** What the view shows now, read after its name ("Browser · Lisbon weekend"). */
  description?: string;
  /**
   * An agent is working in this view: a quiet violet dot, and this text for
   * screen readers ("Octo is using the browser").
   */
  busyLabel?: string;
  onClose?: () => void;
};

/**
 * With a mouse, a view's close shows on the selected tab, and on another tab
 * while it is hovered or holds keyboard focus. A touch screen has no hover, so
 * there it always shows. Hidden by opacity, so a tab keeps its width, and with
 * no transition of its own, which would replace the button's colour fades.
 */
const CLOSE_ON_HOVER_CLASS = "pointer-fine:opacity-0 pointer-fine:group-hover/view-tab:opacity-100 pointer-fine:group-focus-within/view-tab:opacity-100";

type ConversationSurfaceTabsProps = {
  presentation?: "header" | "composer";
  chatPanelId: string;
  chatNavigation?: ReactNode;
  chatActions?: ReactNode;
  resources: ConversationSurface[];
  activeId: string;
  resourceId: string;
  split: boolean;
  wide: boolean;
  ratio: number;
  onSelect: (id: string) => void;
  onSplitChange: (split: boolean) => void;
};

export function ConversationSurfaceTabs({
  chatPanelId, chatActions, chatNavigation, resources, activeId, resourceId, split, wide, ratio, onSelect, onSplitChange, presentation = "header",
}: ConversationSurfaceTabsProps) {
  const besideComposer = presentation === "composer";
  const tabPreset = besideComposer ? "contained" : "underline";
  // At the top of the screen, toasts start below this bar, not over it.
  const toastClearance = useToastClearanceRef<HTMLDivElement>(!besideComposer);
  const tabs = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef(false);
  const views: ConversationSurface[] = split ? resources : [
    { id: "chat", label: "Chat", panelId: chatPanelId, icon: <ChatBubble className="h-3.5 w-3.5" /> }, ...resources,
  ];
  const selected = split ? resourceId : activeId;
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    // With its last view closed the tab list is hidden: Chat itself takes focus.
    const target = (resources.length ? tabs.current.get(selected) : null) ?? document.getElementById(chatPanelId);
    target?.focus();
  }, [selected, resources.length, chatPanelId]);
  const close = (view: ConversationSurface) => {
    if (!view.onClose) return;
    restoreFocus.current = true;
    view.onClose();
  };
  // Keep Chat within reach while the composer scrolls through open views.
  // One tab list and one set of indices preserve keyboard navigation across both.
  // The compact Chat + Browser pair already fits as one strip at 200% text.
  // Leave its shared container intact so both labels can use its narrow padding.
  const pinChat = besideComposer && !split && (resources.length > 1 || Boolean(resources[0]?.onClose));
  const revealId = pinChat && selected === "chat" ? resources.find(view => view.attention)?.id : selected;
  // Fit the whole file tab, including Close, inside the scroll viewport. With
  // multiple views each sibling must occupy at least the two arrow widths and
  // gaps, or truncating a label could make its own scroll controls oscillate.
  const composerItemSize = resources.length > 1 ? "max-w-full min-w-18 pointer-coarse:min-w-24" : "max-w-full";
  const fileLabels = resources.filter(view => view.id.startsWith("file:")).map(view => view.label);
  const items = views.map((view, index) => (
    <div key={view.id} data-tab-id={view.id} className={`group/view-tab ${tabItemStyles(tabPreset, selected === view.id)} ${pinChat && index > 0 ? composerItemSize : ""}`}>
      <button
        ref={node => { if (node) tabs.current.set(view.id, node); else tabs.current.delete(view.id); }}
        type="button" role="tab" aria-controls={view.panelId}
        aria-selected={selected === view.id} tabIndex={selected === view.id ? 0 : -1}
        aria-label={[view.label, view.dirty ? "unsaved changes" : null, view.attention ? view.attentionLabel ?? "approval needed" : null, view.busyLabel ?? null].filter(Boolean).join(", ")}
        aria-describedby={view.description ? `${view.panelId}-${view.id}-description` : undefined}
        title={view.title ?? view.label}
        data-testid={`conversation-subtab-${view.id}`}
        className={`${tabTriggerStyles(tabPreset)} ${pinChat ? "min-w-11 max-sm:px-1" : ""}`}
        onClick={() => onSelect(view.id)}
        onKeyDown={event => {
          if (event.key === "Delete" && view.onClose) { event.preventDefault(); close(view); return; }
          const next = event.key === "Home" ? 0 : event.key === "End" ? views.length - 1 : event.key === "ArrowRight" ? (index + 1) % views.length : event.key === "ArrowLeft" ? (index + views.length - 1) % views.length : null;
          if (next === null) return;
          event.preventDefault();
          onSelect(views[next].id);
          tabs.current.get(views[next].id)?.focus();
        }}
      ><span className={besideComposer ? "inline-flex min-w-0 max-w-full items-center gap-1.5" : "contents"}><TabLabel
        label={view.id.startsWith("file:") ? <FileViewLabel label={view.label} siblings={fileLabels} /> : view.label}
        icon={besideComposer ? undefined : view.icon} dirty={view.dirty}>
        {view.busyLabel ? <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-500 dark:bg-violet-400" data-testid={`conversation-subtab-${view.id}-busy`} /> : null}
        {view.attention}
      </TabLabel></span>{view.description ? <span hidden id={`${view.panelId}-${view.id}-description`}>{view.description}</span> : null}</button>
      {view.onClose ? <TabCloseButton label={`Close ${view.label} view`} onClose={() => close(view)}
        className={`mr-1 text-inherit ${selected === view.id ? "" : CLOSE_ON_HOVER_CLASS}`} /> : null}
    </div>
  ));
  const divider = resources.length ? `border-b border-slate-200/70 ${DARK_DIVIDER_BORDER_CLASS}` : "";
  return resources.length || chatActions || chatNavigation ? (
    <div ref={toastClearance} className={`flex min-w-0 shrink-0 items-center ${besideComposer ? "w-fit max-w-full self-start py-1" : `${divider} bg-white ${DARK_PANEL_BG_CLASS}`}`} data-testid="conversation-subtabs" data-presentation={presentation} data-browser-session-safe-zone="true">
      {split || !resources.length ? <div data-testid="conversation-chat-toolbar" className="flex min-w-0 shrink-0 items-center gap-1.5 px-4 text-xs text-slate-500 dark:text-slate-400" style={{ width: split ? `calc((1 - var(--conversation-resource-ratio, ${ratio})) * 100%)` : "100%" }}>
        {split ? <><ChatBubble className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span>Chat</span></> : chatNavigation}
        <div className="ml-auto shrink-0">{chatActions}</div>
      </div> : null}
      <div hidden={!resources.length} className={`flex min-w-0 flex-1 items-center ${pinChat ? "sm:gap-1" : ""}`} role="tablist" aria-label="Conversation views">
        {pinChat ? items[0] : null}
        <HorizontalTabStrip
          activeItemId={revealId} className={pinChat ? "min-w-0 flex-1 max-sm:gap-0" : "min-w-0 flex-1"} contentClassName={`flex items-center ${pinChat ? "" : "w-max"} ${besideComposer ? "gap-1" : ""}`} testId="conversation-resource-tabs"
          renderScrollControl={({ direction, canScroll, scrollByDirection }) => (
            <IconButton aria-label={direction === -1 ? "Scroll views left" : "Scroll views right"} variant="ghost" size="sm" radius="none" isDisabled={!canScroll} onPress={() => scrollByDirection(direction)} className="h-9 w-8 max-[540px]:h-10">
              {direction === -1 ? <NavArrowLeft className="h-4 w-4" /> : <NavArrowRight className="h-4 w-4" />}
            </IconButton>
          )}
        >
          {pinChat ? items.slice(1) : items}
        </HorizontalTabStrip>
      </div>
      {!split && resources.length > 0 && activeId === "chat" ? chatActions : null}
      {wide ? <IconButton variant="ghost" size="sm" radius="none" title={split ? "Show one view" : "Show side by side"} aria-label={split ? "Show one view" : "Show side by side"} aria-pressed={split} onPress={() => onSplitChange(!split)} className="mx-1 shrink-0"><ViewColumns3 className="h-4 w-4" /></IconButton> : null}
    </div>
  ) : null;
}

export function ConversationSurfaceLayout({
  chat, content, onRatioChange, onRatioPreview, showTabs = true, ...tabs
}: ConversationSurfaceTabsProps & {
  showTabs?: boolean;
  chat: ReactNode;
  content: ReactNode;
  onRatioChange: (ratio: number) => void;
  onRatioPreview?: (ratio: number) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const previewRatio = useCallback((ratio: number) => {
    root.current?.style.setProperty("--conversation-resource-ratio", String(ratio));
    onRatioPreview?.(ratio);
  }, [onRatioPreview]);
  return <div ref={root} className="flex min-h-0 flex-1 flex-col" data-testid="conversation-surface-layout" data-layout={tabs.split ? "split" : "single"} style={{ "--conversation-resource-ratio": tabs.ratio } as CSSProperties}>
    {showTabs ? <ConversationSurfaceTabs {...tabs} /> : null}
    <div className="min-h-0 flex-1">
      <ResizablePanels main={chat} side={content} mode={tabs.split ? "split" : tabs.activeId === "chat" || !tabs.resources.length ? "main" : "side"} ratio={tabs.ratio} minRatio={0.35} maxRatio={0.7} onRatioChange={onRatioChange} onRatioPreview={previewRatio} />
    </div>
  </div>;
}
