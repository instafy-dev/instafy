import { useId, type Ref } from "react";
import { Clock, NavArrowRight, WarningTriangle } from "iconoir-react";
import { DARK_MESSAGE_BG_CLASS } from "../../../theme/darkSurfaces";
import type { QueuedChatPrompt } from "./ChatSendQueue";
import { CHAT_SEND_QUEUE_ITEMS_ID } from "./ChatSendQueueSurface";

export function ChatQueuePreview({
  items,
  expanded,
  onToggleExpanded,
  triggerRef,
}: {
  items: QueuedChatPrompt[];
  expanded: boolean;
  onToggleExpanded: () => void;
  triggerRef: Ref<HTMLButtonElement>;
}) {
  const previewId = useId();
  if (!items.length) return null;
  const perMessage = items.some(item => item.steer);
  const needsAttention = items.some(item => item.errorMessage || item.manualSend);
  const trigger = {
    type: "button", "aria-haspopup": "dialog", "aria-controls": CHAT_SEND_QUEUE_ITEMS_ID,
    "aria-expanded": expanded, onClick: onToggleExpanded,
  } as const;

  return (
    <div className={`flex flex-col items-end gap-1.5 ${expanded ? "pointer-events-none opacity-0" : ""}`} inert={expanded}>
      {items.map((item, index) => {
        const last = index === items.length - 1;
        const warning = perMessage ? item.errorMessage || item.manualSend : needsAttention;
        const label = perMessage || items.length === 1 ? "Queued" : `${items.length} queued`;
        const handle = item.targetHandles[0];
        return (
          <div key={item.id} className="flex max-w-[90%] flex-col items-end sm:max-w-[80%]">
            <button
              {...trigger}
              tabIndex={-1}
              className={`block max-w-full cursor-pointer rounded-2xl bg-slate-50 px-3 py-2 text-left text-sm leading-5 text-slate-600 transition-colors hover:bg-slate-100 ${DARK_MESSAGE_BG_CLASS} dark:text-slate-400 dark:hover:text-slate-300`}
              data-testid="chat-queue-preview-message"
            >
              <span id={`${previewId}-${index}`} className="line-clamp-3 whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">{item.message}</span>
            </button>
            {perMessage || last ? (
              <div className="flex max-w-full flex-wrap items-center justify-end gap-x-3 pr-1 text-xs text-slate-600 dark:text-slate-400">
                <button
                  {...trigger}
                  ref={last ? triggerRef : undefined}
                  tabIndex={last ? 0 : -1}
                  aria-label={`Manage queued messages (${items.length})${needsAttention ? ", action needed" : ""}`}
                  aria-describedby={last ? items.map((_, i) => `${previewId}-${i}`).join(" ") : undefined}
                  className={`flex min-h-6 cursor-pointer items-center gap-1 rounded outline-offset-2 focus-visible:outline-2 focus-visible:outline-sky-600 ${warning ? "text-amber-800 dark:text-amber-300" : "hover:text-slate-700 dark:hover:text-slate-200"}`}
                  data-testid={last ? "chat-send-queue-agent-summary" : undefined}
                >
                  {warning ? <WarningTriangle aria-hidden className="size-3.5 shrink-0" /> : <Clock aria-hidden className="size-3.5 shrink-0" />}
                  {label}{warning ? " · Action needed" : ""}
                  {!item.steer ? <NavArrowRight aria-hidden className="size-3.5 shrink-0" /> : null}
                </button>
                {item.steer ? (
                  <button
                    type="button"
                    title={`Add to @${handle}’s current reply`}
                    aria-label={`Steer now, @${handle}: ${item.message.slice(0, 120)}`}
                    disabled={item.steer.pending || item.steer.disabled}
                    onMouseDown={event => event.preventDefault()}
                    onClick={item.steer.onPress}
                    className="min-h-6 cursor-pointer underline decoration-current/60 underline-offset-2 hover:text-slate-800 focus-visible:outline-sky-600 disabled:cursor-default disabled:opacity-60 dark:hover:text-slate-200"
                    data-testid="chat-queue-preview-steer"
                  >
                    {item.steer.pending ? "Steering…" : "Steer now"}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
