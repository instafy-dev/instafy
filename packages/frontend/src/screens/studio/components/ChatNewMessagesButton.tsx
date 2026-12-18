import type { RefObject } from "react";
import { ArrowDown } from "iconoir-react";
import { Button } from "../../../components/Button";

export function ChatNewMessagesButton({ onPress, hasNewMessages = true, replyInProgress, readingRegionRef }: {
  onPress: () => void;
  hasNewMessages?: boolean;
  replyInProgress?: boolean;
  readingRegionRef?: RefObject<HTMLElement | null>;
}) {
  const label = hasNewMessages ? "New messages" : replyInProgress ? "Reply in progress" : null;
  return <Button type="button" onPress={(event) => {
    // This action disappears after navigation. Keep keyboard focus in the
    // reading region, without opening the composer's software keyboard.
    if (event.target === event.target.ownerDocument.activeElement) {
      readingRegionRef?.current?.focus({ preventScroll: true });
    }
    onPress();
  }} variant="outline" preset="inline" className="pointer-events-auto"
    aria-label={label ? `${label}, jump to latest` : "Jump to latest"} data-testid="chat-new-messages">
    {label ?? "Return to latest"}<ArrowDown aria-hidden="true" className="h-4 w-4" />
  </Button>;
}
