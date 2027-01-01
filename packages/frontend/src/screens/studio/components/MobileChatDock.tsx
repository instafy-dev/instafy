import { ChatBubble, ClockRotateRight } from "iconoir-react";
import { Button } from "../../../components/Button";
import { OctoMark } from "../../../components/OctoMark";

interface MobileChatDockProps {
  onOpenHome: () => void;
  onOpenChatNavigation: (scope: "recent" | "space") => void;
  hasUnreadChats: boolean;
  active?: "home" | "recent" | "space";
}

const destinations = [
  { id: "home", label: "Home", icon: <OctoMark className="size-5.5" /> },
  { id: "recent", label: "Recent", icon: <ClockRotateRight className="size-4.5" /> },
  { id: "space", label: "Space chats", icon: <ChatBubble className="size-4.5" /> },
] as const;

/** The composer and chat picker each own their bottom safe area. */
export function MobileChatDock({ onOpenHome, onOpenChatNavigation, hasUnreadChats, active }: MobileChatDockProps) {
  const inSheet = active === "recent" || active === "space";
  const testId = inSheet ? "mobile-sheet-dock" : "mobile-chat-dock";
  return (
    <nav aria-label="Chat navigation" data-testid={testId}
      className="mobile-chat-dock @container/dock pointer-events-auto grid shrink-0 grid-cols-[1fr_1fr_1.25fr] gap-0.5">
      {destinations.map(({ id, label, icon }) => {
        const unread = id === "recent" && hasUnreadChats;
        return (
          <Button key={id} type="button" variant="ghost" size="icon" radius="xl"
            tone={id === active ? "neutral" : "muted"}
            aria-current={id === active ? "page" : undefined}
            aria-label={unread ? "Recent, unread chats" : undefined}
            aria-haspopup={!inSheet && id !== "home" ? "dialog" : undefined}
            data-testid={!inSheet && id === "recent" ? "chat-composer-navigation-button"
              : inSheet && id === "home" ? "mobile-navigation-home" : `${testId}-${id}`}
            className={`h-12 min-w-0 @max-[21rem]/dock:gap-1 @max-[19rem]/dock:flex-col @max-[19rem]/dock:gap-0 aria-[current=page]:font-semibold ${
              inSheet ? "aria-[current=page]:bg-slate-100 dark:aria-[current=page]:bg-[var(--color-studio-dark-active)]" : ""
            }`}
            onPress={id === "home" ? onOpenHome : () => onOpenChatNavigation(id)}>
            <span className="relative flex h-5.5 shrink-0 items-center" aria-hidden="true">
              {icon}
              {unread ? <span data-testid={inSheet ? "mobile-sheet-dock-badge" : "chat-composer-navigation-badge"}
                className="absolute -right-1 -top-0.5 size-2 rounded-full bg-blue-500 ring-2 ring-white dark:bg-blue-400 dark:ring-[color:var(--color-studio-dark-panel)]" /> : null}
            </span>
            <span className="text-sm leading-4 @max-[21rem]/dock:text-xs">{label}</span>
          </Button>
        );
      })}
    </nav>
  );
}
