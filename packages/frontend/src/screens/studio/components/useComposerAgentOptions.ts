import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentReview } from "../../../conversations/agentReview";
import type { AgentRoute } from "./agentRoute";
import type { AgentMentionMenuTrigger, EditAgentDraft } from "./chat-input/useAgentMentionTriggers";

type OpenMention = { handle: string; anchor: HTMLElement; key: string; edit: EditAgentDraft };

export function useComposerAgentOptions(
  draftKey: string,
  routes: ReadonlyMap<string, AgentRoute>,
  review?: AgentReview,
  disabled = false,
  partnerHandle?: string,
) {
  const [opened, setOpened] = useState<OpenMention | null>(null);
  const key = JSON.stringify([draftKey, review?.sourceMessageId]);
  const close = useCallback(() => setOpened(null), []);
  const restrictions = [
    partnerHandle && `@${partnerHandle} can help`,
    review?.mode === "review" && "Read only",
    review?.requireDifferentAi && "Different provider required",
  ].filter(Boolean).join(" · ");
  const handles = useMemo(() => new Map(Array.from(routes.keys(), handle => [handle, restrictions])), [routes, restrictions]);
  const target = opened && opened.key === key && !disabled && handles.has(opened.handle) ? opened : null;
  const onOpen = useCallback((handle: string, anchor: HTMLElement, edit: EditAgentDraft) => {
    setOpened(current => current?.anchor === anchor ? null : { handle, anchor, key, edit });
  }, [key]);
  const trigger = useMemo<AgentMentionMenuTrigger | undefined>(() => disabled ? undefined : {
    handles, active: target?.anchor ?? null, onOpen,
  }, [disabled, handles, target, onOpen]);

  // Lexical can replace the tag when a restored draft or its recipient changes.
  useEffect(() => {
    if (!opened) return;
    if (!target || !target.anchor.isConnected) { close(); return; }
    const root = target.anchor.closest('[contenteditable="true"]');
    if (!root) return;
    const observer = new MutationObserver(() => {
      if (!root.contains(target.anchor)) close();
    });
    observer.observe(root, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [opened, target, close]);

  return { trigger, target, close };
}

export type AgentMentionMenu = ReturnType<typeof useComposerAgentOptions>;
