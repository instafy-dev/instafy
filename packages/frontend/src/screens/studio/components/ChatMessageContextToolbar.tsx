import { ArrowLeft, NavArrowRight } from "iconoir-react";
import { Button } from "../../../components/Button";
import { useStudioChatReference } from "../../../navigation/StudioListNavigation";
import { ChatColumn } from "./ChatColumn";
import { useStudioSearchReturn } from "./StudioSearchReturnContext";
import { useStudioDesktopLayout } from "../useStudioDesktopLayout";

export function ChatReferenceBack() {
  const { chatReturn } = useStudioChatReference();
  if (!chatReturn) return null;
  const { title, space, onPress } = chatReturn;
  const label = [space, title || "chat"].filter(Boolean).join(" › ");
  return <Button variant="ghost" preset="inline" onPress={onPress} aria-label={`Back to ${label}`}
    title={`Back to ${label}`} data-testid="chat-back-to-reference"
    className="min-w-0 max-w-full self-start gap-1.5 pointer-coarse:min-h-11">
    <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden />
    {space && <><span className="max-w-[min(45vw,18rem)] truncate font-normal text-slate-600 dark:text-slate-400">{space}</span>
      <NavArrowRight className="h-3 w-3 shrink-0" aria-hidden /></>}
    <span className="truncate">{title || (space ? "Chat" : "Back to chat")}</span>
  </Button>;
}

export function ChatMessageContextToolbar({ showChatReturn = false }: { showChatReturn?: boolean }) {
  const searchReturn = useStudioSearchReturn();
  const isLargeScreen = useStudioDesktopLayout();
  const showSearchReturn = isLargeScreen && Boolean(searchReturn.originToken);
  if (!showSearchReturn) return showChatReturn ? <div className="flex shrink-0 px-1.5 empty:hidden"><ChatReferenceBack /></div> : null;
  return <div className="flex-none px-3 sm:px-4">
    <ChatColumn className="flex items-center py-1">
      <Button variant="ghost" preset="inline" onPress={searchReturn.returnToResults} data-testid="chat-back-to-search-results">
        <ArrowLeft aria-hidden="true" className="h-4 w-4" />Back to results
      </Button>
    </ChatColumn>
  </div>;
}
