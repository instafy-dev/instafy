import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { ChatLines, Clock, GitBranch, Page } from "iconoir-react";
import { useLocation } from "react-router-dom";
import { desktopTitleBarFree, DESKTOP_TITLE_BAR_HEIGHT_PX } from "../lib/desktopShell";
import { CHAT_COLUMN_CLASS_NAME } from "../screens/studio/components/ChatColumn";
import { CHAT_INPUT_CONTROL_HEIGHT_CLASS } from "../screens/studio/components/chat-input/chatInputGrowth";
import { readStoredSidebarCollapsed } from "../screens/studio/sidebarPreference";
import { ChatsIcon } from "./AppIcons";
import { OctoMark } from "./OctoMark";
import { OpeningStatus, useOpeningStatusDue } from "./OpeningStatus";
import "../screens/studio/components/ChatReadingLayout.css";
import "./StudioEntryFrame.css";

const STUDIO_OPENING_DELAY_MS = 500;

// Use only fixed labels here. A URL, the previous account's tabs and a remembered
// space are not evidence that the viewer can read a particular conversation.
function destination(search: string) {
  const params = new URLSearchParams(search);
  switch (params.get("panel")) {
    case "home": return "Home";
    case "team": return "Team";
    case "settings": return params.get("settingsTab") === "profile" ? "Your settings" : "Settings";
    case "code": return "Files";
    case "sourceControl": return "Changes";
    case "projects": return "Spaces";
    case "chat":
    case null: return "Chat";
    default: return "Studio";
  }
}

/** Reserve the reading column and composer without creating a temporary editable chat. */
export function ChatEntryPlaceholder({ showComposer = true }: { showComposer?: boolean }) {
  const bottom = showComposer ? "mb-[max(var(--instafy-safe-area-inset-bottom),0.5rem)]" : "mb-2";
  const placeholder = (
    <div aria-hidden="true" className={`studio-chat-placeholder mt-auto opacity-80 ${CHAT_COLUMN_CLASS_NAME} ${bottom}`}>
      <div className="ml-auto h-8 w-2/5 rounded-2xl bg-slate-100 dark:bg-white/5" />
      <div className="mt-5 h-2.5 w-3/5 rounded-full bg-slate-100 dark:bg-white/5" />
      <div className="mt-3 h-2.5 w-1/3 rounded-full bg-slate-100 dark:bg-white/5" />
      {showComposer && (
        <div className="mt-5 rounded-full border border-slate-200 p-1.5 dark:border-white/10">
          <div className={CHAT_INPUT_CONTROL_HEIGHT_CLASS} />
        </div>
      )}
    </div>
  );
  // The mounted transcript already supplies its pane insets and scrollbar gutter.
  if (!showComposer) return placeholder;
  return (
    <div className="chat-transcript-viewport mt-auto">
      <div className="studio-scrollbar chat-transcript-scroll chat-reading-inset overflow-hidden">
        {placeholder}
      </div>
    </div>
  );
}

// React replaces the individual fallbacks as auth, code and access resolve.
// Keep one frame, one timer and one live region across those handoffs.
type EntryStage = "opening" | "finding";
const PendingStage = createContext<((stage: EntryStage | null) => void) | null>(null);

export function StudioEntryBoundary({ children }: { children: ReactNode }) {
  const [stage, setStage] = useState<EntryStage | null>(null);
  return (
    <PendingStage.Provider value={setStage}>
      {stage && <EntrySurface stage={stage} />}
      {children}
    </PendingStage.Provider>
  );
}

export function StudioEntryFrame({ findingSpaces = false }: { findingSpaces?: boolean }) {
  const setStage = useContext(PendingStage);
  const stage = findingSpaces ? "finding" : "opening";
  useLayoutEffect(() => {
    if (!setStage) return;
    setStage(stage);
    return () => setStage(null);
  }, [setStage, stage]);
  return setStage ? null : <EntrySurface stage={stage} />;
}

const navigation = [["Chats", ChatsIcon], ["Automations", Clock], ["Files", Page], ["Changes", GitBranch]] as const;

function EntrySurface({ stage }: { stage: EntryStage }) {
  const { search } = useLocation();
  const title = destination(search);
  const global = title === "Home" || title === "Your settings";
  const [collapsed] = useState(readStoredSidebarCollapsed);
  // StudioStartupGate already delays the more specific space lookup status.
  const showStatus = useOpeningStatusDue(true, STUDIO_OPENING_DELAY_MS) || stage === "finding";
  const titleBarFree = desktopTitleBarFree();
  return (
    <div className="studio-entry" data-testid="studio-entry-frame" data-global={global} data-collapsed={collapsed}>
      <div className="studio-entry-rail" aria-hidden="true" style={titleBarFree ? { marginTop: DESKTOP_TITLE_BAR_HEIGHT_PX } : undefined}>
        <OctoMark className="h-6 w-6 text-brand-ink dark:text-brand-paper" />
      </div>
      {!global && <div className="studio-entry-nav" aria-hidden="true">
        {navigation.map(([label, Icon]) => (
          <div className="flex h-[52px] items-center gap-4 font-medium" key={label}>
            <Icon className="h-6 w-6 shrink-0" />
            {!collapsed && <span>{label}</span>}
          </div>
        ))}
      </div>}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className={titleBarFree ? "studio-entry-title instafy-titlebar-drag" : "studio-entry-title"}>
          <span>{title === "Chat" && <ChatLines className="h-4 w-4" aria-hidden="true" />}{title}</span>
        </div>
        <div className="studio-entry-body">
          {showStatus && <div className="flex justify-center p-4">
            <OpeningStatus>{stage === "finding" ? "Finding your spaces…" : "Opening Studio…"}</OpeningStatus>
          </div>}
          {title === "Chat" && <ChatEntryPlaceholder />}
        </div>
      </div>
    </div>
  );
}
