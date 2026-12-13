import { useLayoutEffect, useRef } from "react";
import { $createTextNode, $getRoot, type LexicalEditor, type MutationListener, type NodeKey } from "lexical";
import { normalizeAgentHandle } from "../../../../assistants/localBuiltInAssistantCatalog";
import { AgentMentionNode } from "./AgentMentionNode";
import { AssistantMentionNode } from "./AssistantMentionNode";

export type EditAgentDraft = (edit: { recipient: string } | { quote: string }) => void;

export type AgentMentionMenuTrigger = {
  handles: ReadonlyMap<string, string>;
  active: HTMLElement | null;
  onOpen: (handle: string, anchor: HTMLElement, edit: EditAgentDraft) => void;
};

// Keep the indicator out of the editable text, clipboard and serialized draft.
const triggerClasses = [
  "cursor-pointer", "hover:brightness-95", "dark:hover:brightness-125",
  "focus-visible:outline-2", "focus-visible:outline-offset-1", "focus-visible:outline-primary-500",
  "after:ml-1.5", "after:size-1.5", "after:opacity-70",
];
const chevron = ["after:mb-0.5", "after:rotate-45", "after:border-r-[1.5px]", "after:border-b-[1.5px]"];
const dot = ["after:rounded-full", "after:bg-current"];

function decorate(anchor: HTMLElement, menu?: AgentMentionMenuTrigger) {
  const handle = normalizeAgentHandle(anchor.textContent ?? "");
  const label = handle ? menu?.handles.get(handle) : undefined;
  if (!menu || !handle || label === undefined) {
    if (!anchor.hasAttribute("data-agent-options")) return;
    for (const name of ["data-agent-options", "role", "tabindex", "aria-haspopup", "aria-expanded", "aria-label"]) {
      anchor.removeAttribute(name);
    }
    anchor.classList.remove(...triggerClasses, ...chevron, ...dot);
    return;
  }
  anchor.dataset.agentOptions = handle;
  anchor.tabIndex = 0;
  anchor.setAttribute("role", "button");
  anchor.setAttribute("aria-haspopup", "dialog");
  anchor.setAttribute("aria-expanded", String(menu.active === anchor));
  anchor.setAttribute("aria-label", `Options for @${handle}${label ? `, ${label}` : ""}`);
  anchor.classList.remove(...(label ? chevron : dot));
  anchor.classList.add(...triggerClasses, ...(label ? dot : chevron));
}

export function agentMenuAnchor(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-agent-options]") : null;
}

export function useAgentMentionTriggers(editor: LexicalEditor, menu?: AgentMentionMenuTrigger) {
  const current = useRef(menu);
  const mentions = useRef(new Map<NodeKey, HTMLElement>());
  const enabled = !!menu;

  useLayoutEffect(() => {
    current.current = menu;
    for (const anchor of mentions.current.values()) decorate(anchor, menu);
  }, [menu]);

  useLayoutEffect(() => {
    if (!enabled) return;
    // Listen only to Lexical's two agent node types. A person with the same
    // handle, or plain text that looks like a mention, stays ordinary text.
    const anchors = mentions.current;
    const sync: MutationListener = mutations => {
      for (const [key, mutation] of mutations) {
        const anchor = mutation === "destroyed" ? null : editor.getElementByKey(key);
        if (!anchor) {
          anchors.delete(key);
          continue;
        }
        anchors.set(key, anchor);
        decorate(anchor, current.current);
      }
    };
    const removeAgents = editor.registerMutationListener(AgentMentionNode, sync, { skipInitialization: false });
    const removeAssistant = editor.registerMutationListener(AssistantMentionNode, sync, { skipInitialization: false });

    const keepCaret = (event: PointerEvent) => {
      if (event.button !== 0 || event.shiftKey || !agentMenuAnchor(event.target)) return;
      // Suppress focus before mobile browsers can summon the soft keyboard.
      event.preventDefault();
      event.stopPropagation();
    };
    // WebKit can suppress the click after a touch in an edited contenteditable.
    // Activate a stationary tap on release and suppress its compatibility click.
    let touch: Touch | undefined;
    const startTap = (event: TouchEvent) => {
      touch = event.touches.length === 1 && agentMenuAnchor(event.target) ? event.touches[0] : undefined;
    };
    const open = (event: MouseEvent | KeyboardEvent | TouchEvent) => {
      const anchor = agentMenuAnchor(event.target);
      const handle = anchor?.dataset.agentOptions;
      if (!anchor || !handle || !current.current?.handles.has(handle)) return;
      if ("changedTouches" in event) {
        const start = touch;
        touch = undefined;
        const end = event.changedTouches[0];
        if (!start || !end || start.identifier !== end.identifier || event.touches.length ||
            Math.hypot(start.clientX - end.clientX, start.clientY - end.clientY) > 10) return;
      } else if ("key" in event) {
        if (event.key !== "Enter" && event.key !== " ") return;
      } else if (event.button !== 0 || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      if ("key" in event && (event.repeat || event.isComposing)) return;
      current.current.onOpen(handle, anchor, edit => {
        if (!editor.isEditable() || !editor.getRootElement()?.contains(anchor) ||
            !current.current?.handles.has(handle)) return;
        // Keep picker-backed people, the undo history and the rest of the draft intact.
        editor.update(() => {
          const root = $getRoot();
          if ("quote" in edit) {
            root.selectEnd().insertRawText("\n" + edit.quote);
            return;
          }
          const first = root.getFirstDescendant();
          if (!(first instanceof AgentMentionNode || first instanceof AssistantMentionNode) ||
              normalizeAgentHandle(first.getTextContent()) !== handle ||
              !current.current?.handles.has(edit.recipient)) return;
          first.replace($createTextNode("@" + edit.recipient));
        });
      });
    };
    const removeRoot = editor.registerRootListener((root, previous) => {
      previous?.removeEventListener("pointerdown", keepCaret, true);
      previous?.removeEventListener("touchstart", startTap, true);
      previous?.removeEventListener("touchend", open, true);
      previous?.removeEventListener("click", open, true);
      previous?.removeEventListener("keydown", open, true);
      root?.addEventListener("pointerdown", keepCaret, true);
      root?.addEventListener("touchstart", startTap, { capture: true, passive: true });
      root?.addEventListener("touchend", open, { capture: true, passive: false });
      root?.addEventListener("click", open, true);
      root?.addEventListener("keydown", open, true);
    });
    return () => {
      removeRoot();
      removeAssistant();
      removeAgents();
      for (const anchor of anchors.values()) decorate(anchor);
      anchors.clear();
    };
  }, [editor, enabled]);
}
