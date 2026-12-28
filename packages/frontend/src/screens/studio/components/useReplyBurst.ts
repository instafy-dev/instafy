import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ChatMessage } from "../types";
import { extractAgentJobId } from "./chatMessagePresentation";

// A provider can send several screens of text just before the saved reply.
// Keep the full reply in the DOM for copy and actions. Reveal only the new
// height, letting the same resize observer that follows drafts stay pinned.
export function useReplyBurst(
  scope: string | null,
  drafts: ChatMessage[],
  messages: ChatMessage[],
  scroll: RefObject<HTMLDivElement | null>,
  following: RefObject<boolean>,
) {
  const prior = useRef<{ scope: string; drafts: ChatMessage[]; height: number; expires?: number } | null>(null);
  useLayoutEffect(() => {
    const node = scroll.current;
    const last = prior.current;
    if (!node || !scope || !following.current) {
      prior.current = null;
      return;
    }
    // A draft update and completion can commit before the next paint.
    // Count the update as seen only if it gets a frame of its own.
    if (drafts.length && last?.scope === scope && drafts.length === last.drafts.length &&
        drafts.every((draft, i) => draft.id === last.drafts[i].id && draft.content.startsWith(last.drafts[i].content))) {
      const frame = requestAnimationFrame(() => { prior.current = { scope, drafts, height: node.scrollHeight }; });
      return () => cancelAnimationFrame(frame);
    }
    prior.current = drafts.length ? { scope, drafts, height: node.scrollHeight } : null;
    if (last?.scope !== scope || last.drafts === drafts || (last.expires && Date.now() >= last.expires)) return;
    let matched = false;
    for (const draft of last.drafts) {
      if (drafts.some(next => next.id === draft.id)) continue;
      const job = extractAgentJobId(draft);
      const saved = job && messages.find(message => message.role === "assistant" &&
        message.content.length > draft.content.length && extractAgentJobId(message) === job &&
        message.metadata?.outcome === "succeeded" &&
        message.content.startsWith(draft.content));
      if (!saved) continue;
      matched = true;
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      // Even a short list can fill several screens above a phone keyboard.
      const growth = node.scrollHeight - last.height;
      if (growth < node.clientHeight / 2) continue;
      const id = CSS.escape(saved.id);
      const reply = node.querySelector<HTMLElement>(
        `[data-chat-message-id="${id}"], [data-chat-message-ids~="${id}"] .chat-thread-reply`,
      );
      if (!reply?.animate) continue;
      const height = reply.offsetHeight;
      if (height < node.clientHeight / 2) continue;
      reply.animate([
        { maxHeight: `${Math.max(24, height - growth)}px`, overflowY: "clip" },
        { maxHeight: `${height}px`, overflowY: "clip" },
      ], { duration: 320, easing: "ease-out" });
    }
    // A terminal run event may clear the preview just before the saved
    // message arrives. Remember the old height briefly without keeping a row.
    if (!matched && !drafts.length) prior.current = { ...last, expires: last.expires ?? Date.now() + 250 };
  }, [scope, drafts, messages, scroll, following]);
}
