import { Lock } from "iconoir-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { Button } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
import type { OrganizationChatTab } from "../../../workspace/useOrganizationChatTabs";

export function ChatListButton({
  testId, title, space, account, tab, selected, pending, unread, privateChat, onPress,
}: {
  testId: string;
  title: string;
  space?: string | null;
  account?: string | null;
  tab?: OrganizationChatTab;
  selected: boolean;
  pending?: boolean;
  unread: boolean;
  privateChat?: boolean;
  onPress: () => void;
}) {
  // Keep the latest committed navigation and account guards even when the
  // label and badges did not change and the button can skip rendering.
  const action = useRef(onPress);
  useLayoutEffect(() => { action.current = onPress; }, [onPress]);
  const approvalTabId = tab?.attention ? tab.id : undefined;
  const running = tab?.running && !tab.attention;
  const dirty = tab?.dirty;
  const detail = [title, space, account, privateChat && "Private", unread && "Unread", approvalTabId && "Approval needed",
    dirty && "Unsent draft", running && "Reply in progress"].filter(Boolean).join(", ");
  return useMemo(() => <Button variant="ghost" size="sm" radius="lg" fullWidth
    data-testid={testId} data-unread={unread ? "true" : "false"}
    aria-current={selected ? "page" : undefined}
    aria-label={detail} title={detail} onPress={() => action.current()}
    className={`${space || account ? "!min-h-12" : "!min-h-11 pointer-coarse:!min-h-12"} min-w-0 !justify-start !gap-2 !px-2 !py-1.5 text-left focus-visible:ring-inset data-[pressed]:!translate-y-0 data-[pressed]:!scale-100 ${selected || pending ? "!bg-slate-200/60 dark:!bg-white/10" : ""}`}>
    <span className="min-w-0 flex-1">
      <span className={`block truncate text-sm leading-5 text-slate-800 dark:text-slate-100 ${unread ? "font-semibold" : "font-normal"}`}>{title}</span>
      {space || account ? <span className="flex items-center gap-1 text-xs font-normal leading-4 text-slate-600 dark:text-slate-400">
        {space ? <span className="truncate">{space}</span> : null}
        {space && account ? <span aria-hidden="true">·</span> : null}
        {account ? <span className={space ? "max-w-[60%] shrink-0 truncate" : "truncate"}>{account}</span> : null}
      </span> : null}
    </span>
    {privateChat ? <Lock className="size-3.5 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true" /> : null}
    {approvalTabId ? <span className="text-xs text-amber-600" data-testid={`mobile-navigation-chat-approve-${approvalTabId}`}>Approve</span> : null}
    {dirty ? <span className="text-xs text-slate-500 dark:text-slate-400">Draft</span> : null}
    {pending || running ? <Spinner size="sm" tone="primary" aria-hidden="true" /> : null}
    {unread ? <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden="true" /> : null}
  </Button>, [account, approvalTabId, detail, dirty, pending, privateChat, running, selected, space, testId, title, unread]);
}
