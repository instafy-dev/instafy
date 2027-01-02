import { Capacitor } from "@capacitor/core";
import type { ClipboardEvent, CompositionEventHandler, KeyboardEvent } from "react";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ContentEditable, type ContentEditableProps } from "@lexical/react/LexicalContentEditable";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { EditorState, LexicalEditor } from "lexical";
import {
  $createRangeSelectionFromDom,
  $getRoot,
  $getSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  $setCompositionKey,
  $setSelection,
  CLEAR_HISTORY_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  SKIP_SCROLL_INTO_VIEW_TAG,
} from "lexical";
import { hasDraftPrefix } from "../../../../conversations/chatDraft";
import { RecordingIndicator } from "../RecordingIndicator";
import { textTones } from "../../../../styles/typography";
import { AgentMentionNode } from "./AgentMentionNode";
import { AssistantMentionNode } from "./AssistantMentionNode";
import { $applyChatInputText } from "./chatInputState";
import { AssistantMentionsPlugin, type MentionAgentProfile } from "./AssistantMentionsPlugin";
import { formatGhostSuggestionRemainderForDisplay } from "./ghostSuggestionDisplay";
import { clearSentRows, measureSentRows, trimSentRows } from "./sentRows";
import { SlashCommandsPlugin } from "./SlashCommandsPlugin";
import { UserMentionNode } from "./UserMentionNode";
import { agentMenuAnchor, useAgentMentionTriggers, type AgentMentionMenuTrigger } from "./useAgentMentionTriggers";
import {
  CHAT_INPUT_CONTROL_HEIGHT_CLASS,
  CHAT_INPUT_LINE_HEIGHT_PX,
  CHAT_INPUT_TYPOGRAPHY_CLASS,
  CHAT_INPUT_OVERLAY_TOP_CLASS,
  CHAT_INPUT_VERTICAL_PADDING_CLASS,
  resolveChatInputMaxHeightPx,
  resolveChatInputMaxLines,
} from "./chatInputGrowth";
import { useCoarsePointer } from "../../../../hooks/useCoarsePointer";
import type { ControllerProjectMember } from "../../../../sdk/instafy";
import { installBrowserUseVirtualClipboardForAutomation } from "./browserUseVirtualClipboard";
import "./chatInput.css";

// Lexical types the placeholder and aria-placeholder as a pair (both or
// neither); this keeps that pairing per union member when spreading.
type ChatInputPlaceholderProps = ContentEditableProps extends infer P
  ? P extends ContentEditableProps
    ? Pick<P, "placeholder" | "aria-placeholder">
    : never
  : never;

export type { AgentMentionMenuTrigger } from "./useAgentMentionTriggers";

export type ChatInputHandle = {
  focus: () => void;
  focusAfterValueSync: () => void;
  prependQuote: (quote: string) => void;
  appendDraftText: (text: string) => void;
  acceptGhostSuggestion: (remainder: string) => void;
  canAcceptGhostSuggestion?: () => boolean;
  canSendPrefix: (prefix: string) => boolean;
  consumePrefix: (prefix: string) => boolean;
  clear: () => void;
};

type ChatInputProps = {
  draftKey?: string | null;
  value: string;
  editorState: string | null;
  placeholder: string;
  ariaLabel?: string;
  ghostSuggestionRemainder?: string | null;
  pendingPrefix?: string | null;
  continuousTyping?: boolean;
  agentHandles: string[];
  agentMentionMenu?: AgentMentionMenuTrigger;
  agentProfiles?: MentionAgentProfile[];
  mentionableUsers?: ControllerProjectMember[];
  onChange: (nextValue: string, editorState: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  onCompositionStart?: CompositionEventHandler<HTMLDivElement>;
  onCompositionEnd?: CompositionEventHandler<HTMLDivElement>;
  onTyping?: () => void;
  recordingIndicatorActive?: boolean;
  recordingIndicatorLabel?: string | null;
  compact?: boolean;
  // Narrow (< sm) viewports cap growth at fewer lines; the composer passes the
  // same JS breakpoint it uses for its own layout so both agree.
  compactViewport?: boolean;
  compactTextHeight?: number;
  expanded?: boolean;
  readOnly?: boolean;
  onReadOnlyKeyDown?: () => void;
};

// Check the live editor, since typing can get ahead of React's controlled value.
// Only consume a prefix of one plain text node. Never rebuild a rich draft.
function $matchingDraftText(element: HTMLElement, prefix: string) {
  const root = $getRoot();
  const paragraph = root.getFirstChild();
  if (root.getChildrenSize() !== 1 || !$isParagraphNode(paragraph) || paragraph.getChildrenSize() !== 1) {
    return null;
  }
  const node = paragraph.getFirstChild();
  if (!$isTextNode(node) || !node.isSimpleText() || node.getFormat() || node.getStyle()) {
    return null;
  }
  const value = node.getTextContent();
  return value === element.textContent && !/[\r\n]/.test(value) && hasDraftPrefix(value, prefix)
    ? node
    : null;
}

function applySerializedEditorState(editor: LexicalEditor, serializedState: string): boolean {
  try {
    const parsed = editor.parseEditorState(serializedState);
    editor.setEditorState(parsed);
    return true;
  } catch (_error) {
    return false;
  }
}

function ChatInputEditor(
  {
    value,
    editorState,
    draftKey,
    placeholder,
    ariaLabel = "Ask Octo",
    ghostSuggestionRemainder,
    pendingPrefix,
    continuousTyping = false,
    agentHandles,
    agentMentionMenu,
    agentProfiles,
    mentionableUsers,
    onChange,
    onKeyDown,
    onPaste,
    onTyping,
    onCompositionStart,
    onCompositionEnd,
    recordingIndicatorActive,
    recordingIndicatorLabel,
    compact,
    compactViewport = false,
    compactTextHeight,
    expanded = false,
    readOnly = false,
    onReadOnlyKeyDown,
  }: ChatInputProps,
  ref: React.Ref<ChatInputHandle>
) {
  const [editor] = useLexicalComposerContext();
  const composingRef = useRef(false);
  useAgentMentionTriggers(editor, readOnly ? undefined : agentMentionMenu);
  const lastValueRef = useRef(value);
  const lastEditorStateRef = useRef<string | null>(editorState ?? null);
  const controlledValueRef = useRef(value ?? "");
  const controlledEditorStateRef = useRef<string | null>(editorState ?? null);
  const lastDraftKeyRef = useRef(draftKey ?? null);
  const pendingLocalChangeRef = useRef<{ value: string; editorState: string } | null>(null);
  const pendingSelectEndAfterSyncRef = useRef(false);
  const showRecordingIndicator = recordingIndicatorActive === true;
  const coarsePointer = useCoarsePointer();
  // The editor's box in the one-row composer: the row controls' height as
  // its minimum and (control − line) / 2 of padding on each side, so a
  // single line (and the last line of a wrapped draft, since the row is
  // items-end) centres on the controls (see chatInputGrowth.ts). The
  // Browser-session condensed bar (compact) keeps its own tighter box. The
  // overlays sit on the first line, so they carry the same top offset.
  const textPaddingClass = compact && !expanded ? "py-0.5" : CHAT_INPUT_VERTICAL_PADDING_CLASS;
  // Keep the padding outside the scrolling multiline field so it never
  // exposes half of the previous or next line at the scroll limits.
  const padOutside = !continuousTyping && compactTextHeight !== undefined;
  const editorBoxClass = expanded
    ? "h-full min-h-0"
    : compact
    ? "min-h-7 max-h-24"
    : padOutside ? "min-h-5" : CHAT_INPUT_CONTROL_HEIGHT_CLASS;
  const overlayTopClass = compact ? "top-1 sm:top-0.5" : CHAT_INPUT_OVERLAY_TOP_CLASS;
  const overlayPaddingClass = compact ? "py-1 sm:py-0.5" : CHAT_INPUT_VERTICAL_PADDING_CLASS;
  const maxHeightPx = expanded || compact ? null : compactTextHeight ?? (continuousTyping
    ? resolveChatInputMaxLines({ compactViewport }) * CHAT_INPUT_LINE_HEIGHT_PX
    : resolveChatInputMaxHeightPx({ compactViewport, coarsePointer }));
  const showGhostSuggestion = !pendingPrefix && !readOnly && !showRecordingIndicator && Boolean(ghostSuggestionRemainder);
  const displayedGhostSuggestionRemainder = showGhostSuggestion
    ? formatGhostSuggestionRemainderForDisplay(ghostSuggestionRemainder ?? "")
    : "";

  const ghostViewportRef = useRef<HTMLDivElement>(null);
  const ghostSentRef = useRef<HTMLSpanElement>(null);
  const syncGhostViewport = useCallback(() => {
    const input = editor.getRootElement();
    const preview = ghostViewportRef.current;
    if (!input || !preview) return;

    // The muted prefix in a mixed Auto row is a pseudo-element. Mirror
    // its width in the overlay only, never in the editable text.
    const sent = input.firstElementChild?.getAttribute("data-sent-text") ?? "";
    if (ghostSentRef.current && ghostSentRef.current.textContent !== sent) {
      ghostSentRef.current.textContent = sent;
    }
    // Keep the fractional layout width: rounding it to clientWidth can
    // wrap a long prefix differently. Subtract only a classic scrollbar.
    const scrollbarWidth = input.offsetWidth - input.clientWidth;
    preview.style.width = scrollbarWidth ? `calc(100% - ${scrollbarWidth}px)` : "";
    // The inline Auto composer centers a single line in a two-line field.
    // Follow the editable paragraph, even when the suggestion itself wraps.
    const paragraph = input.firstElementChild;
    if (continuousTyping && paragraph) {
      const top = paragraph.getBoundingClientRect().top - input.getBoundingClientRect().top + input.scrollTop;
      preview.style.paddingBlockStart = `${Math.max(0, top)}px`;
    } else {
      preview.style.paddingBlockStart = "";
    }
    preview.scrollTop = input.scrollTop;
    // Suggestions belong at the end of the draft. Scrolling back to read
    // earlier lines must not paint a fragment against the bottom edge.
    const selection = input.ownerDocument.getSelection();
    const caretMoved = input.ownerDocument.activeElement === input && (
      !selection?.isCollapsed || !input.contains(selection.anchorNode) ||
      selection.anchorNode !== input.firstElementChild?.lastElementChild?.lastChild ||
      selection.anchorOffset !== selection.anchorNode?.textContent?.length
    );
    // Tab accepts the entire insertion. Never offer a clipped ending whose
    // hidden words could then become part of an Auto request.
    const bounds = preview.getBoundingClientRect();
    const lines = Array.from(preview.lastElementChild?.getClientRects() ?? []).filter(rect => rect.width > 0);
    const clipped = !lines.length || lines.some(rect => rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1 ||
      rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
    preview.style.visibility = clipped || caretMoved || composingRef.current ||
      input.firstElementChild?.hasAttribute("data-clearing-text") ||
      input.scrollHeight - input.clientHeight - input.scrollTop > 1 ? "hidden" : "";
  }, [continuousTyping, editor]);

  useLayoutEffect(() => {
    if (!showGhostSuggestion) return;
    syncGhostViewport();
    const input = editor.getRootElement();
    if (!input) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncGhostViewport);
    observer?.observe(input);
    input.ownerDocument.addEventListener("selectionchange", syncGhostViewport);
    const rows = continuousTyping ? new MutationObserver(syncGhostViewport) : null;
    rows?.observe(input, { subtree: true, attributeFilter: ["data-sent-text", "data-clearing-text"] });
    return () => {
      observer?.disconnect();
      rows?.disconnect();
      input.ownerDocument.removeEventListener("selectionchange", syncGhostViewport);
    };
  }, [editor, showGhostSuggestion, syncGhostViewport, continuousTyping, displayedGhostSuggestionRemainder, value]);

  useEffect(() => {
    if (Capacitor.getPlatform() !== "android") return;
    const dismissCaretHandle = () => {
      const input = editor.getRootElement();
      if (!input || input !== document.activeElement) return;
      const selection = window.getSelection();
      // WebView can leave its insertion handle over the next tap after the
      // keyboard closes. Reset only the caret in place, keeping selections.
      if (selection?.isCollapsed && input.contains(selection.focusNode)) {
        selection.collapse(selection.focusNode, selection.focusOffset);
      }
    };
    window.addEventListener("keyboardDidHide", dismissCaretHandle);
    return () => window.removeEventListener("keyboardDidHide", dismissCaretHandle);
  }, [editor]);

  useEffect(() => {
    if (import.meta.env.DEV) {
      installBrowserUseVirtualClipboardForAutomation();
    }
  }, []);

  useEffect(() => {
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  useLayoutEffect(() => {
    const input = editor.getRootElement();
    if (!continuousTyping || !input) return;
    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => trimSentRows(input));
    observer?.observe(input);
    return () => {
      observer?.disconnect();
      clearSentRows(input);
    };
  }, [continuousTyping, draftKey, editor]);

  // A DOM highlight doesn't change the Lexical document, undo stack or caret.
  // Refresh it after each edit because Lexical can replace the backing text.
  useEffect(() => {
    if (!pendingPrefix || typeof Highlight === "undefined" || !globalThis.CSS?.highlights) return;
    const element = editor.getRootElement();
    if (!element || value !== element.textContent) return;
    const text = editor.getEditorState().read(() => {
      const node = $matchingDraftText(element, pendingPrefix);
      return node && editor.getElementByKey(node.getKey())?.firstChild;
    });
    if (!(text instanceof Text) || !text.data.startsWith(pendingPrefix)) return;
    const range = new Range();
    range.setStart(text, 0);
    range.setEnd(text, pendingPrefix.length);
    const highlight = new Highlight(range);
    CSS.highlights.set("instafy-draft", highlight);
    return () => {
      if (CSS.highlights.get("instafy-draft") === highlight) CSS.highlights.delete("instafy-draft");
    };
  }, [editor, pendingPrefix, value]);

  // The placeholder rides on the ContentEditable itself so assistive tech
  // announces it (aria-placeholder); the visual overlay is unchanged. Lexical
  // types the pair together: no overlay, no aria-placeholder.
  const placeholderProps: ChatInputPlaceholderProps =
    showGhostSuggestion || showRecordingIndicator
      ? { placeholder: null }
      : {
          "aria-placeholder": placeholder,
          placeholder: (
            <div
              data-chat-placeholder
              className={`pointer-events-none absolute inset-x-0 z-10 block overflow-hidden text-ellipsis whitespace-nowrap pr-2 ${CHAT_INPUT_TYPOGRAPHY_CLASS} ${textTones.muted} ${overlayTopClass} ${
                readOnly ? "opacity-60" : ""
              }`}
            >
              {placeholder}
            </div>
          ),
        };

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        // A pointer press on Auto-send keeps this editor focused. Resuming
        // mid-correction must not move the caret or re-arm an end selection.
        const input = editor.getRootElement();
        if (continuousTyping && input && input.ownerDocument.activeElement === input) return;
        editor.update(() => {
          $getRoot().selectEnd();
        });
        editor.focus();
        // Lexical routes focus() through its async update loop and can no-op
        // on an editor that has never held focus; the DOM fallback guarantees
        // the caret actually lands for programmatic callers.
        const rootElement = editor.getRootElement();
        if (rootElement && document.activeElement !== rootElement) {
          rootElement.focus();
        }
      },
      focusAfterValueSync: () => {
        pendingSelectEndAfterSyncRef.current = true;
      },
      canSendPrefix: (prefix) => {
        const element = editor.getRootElement();
        if (
          !element ||
          element.ownerDocument.activeElement !== element ||
          composingRef.current ||
          editor.isComposing() ||
          !editor.isEditable()
        ) {
          return false;
        }
        return editor.read(() => {
          const node = $matchingDraftText(element, prefix);
          if (!node) return false;
          const selection = $createRangeSelectionFromDom(element.ownerDocument.getSelection(), editor);
          return (
            !!selection &&
            selection.isCollapsed() &&
            selection.anchor.key === node.getKey() &&
            selection.anchor.offset === node.getTextContentSize()
          );
        });
      },
      consumePrefix: (prefix) => {
        const element = editor.getRootElement();
        if (!element || composingRef.current || editor.isComposing() || !editor.isEditable()) {
          return false;
        }
        let consumed = false;
        let showSentRows: (() => void) | undefined;
        editor.update(() => {
          const node = $matchingDraftText(element, prefix);
          if (!node) return;
          const separator = !/\s$/.test(prefix) && node.getTextContent()[prefix.length] === " ";
          const removed = prefix.length + (separator ? 1 : 0);
          if (continuousTyping) showSentRows = measureSentRows(element, removed);
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            for (const point of [selection.anchor, selection.focus]) {
              if (point.key === node.getKey()) {
                point.set(point.key, Math.max(0, point.offset - removed), "text");
              }
            }
          }
          node.spliceText(0, removed, "");
          // Undo must not bring a delivered request back into the live draft.
          editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
          consumed = true;
        }, {
          discrete: true,
          tag: element.ownerDocument.activeElement === element ? SKIP_SCROLL_INTO_VIEW_TAG : SKIP_DOM_SELECTION_TAG,
        });
        if (consumed) showSentRows?.();
        return consumed;
      },
      prependQuote: (quote: string) => {
        // Keep the existing nodes, including tagged people and their IDs.
        editor.update(() => {
          const root = $getRoot();
          root.selectStart().insertRawText(quote);
          root.selectEnd();
        });
      },
      appendDraftText: (text: string) => {
        editor.update(() => {
          const root = $getRoot();
          root.selectEnd().insertRawText((root.getTextContent().trim() ? "\n" : "") + text);
          root.selectEnd();
        });
      },
      canAcceptGhostSuggestion: () => {
        const preview = ghostViewportRef.current;
        if (!preview || composingRef.current || editor.isComposing()) return false;
        syncGhostViewport();
        return getComputedStyle(preview).visibility !== "hidden";
      },
      acceptGhostSuggestion: (remainder: string) => {
        if (!remainder) {
          editor.update(() => {
            $getRoot().selectEnd();
          });
          editor.focus();
          return;
        }
        editor.update(() => {
          const root = $getRoot();
          root.selectEnd();
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertText(remainder);
          }
        });
        editor.focus();
      },
      clear: () => {
        composingRef.current = false;
        clearSentRows(editor.getRootElement());
        lastValueRef.current = "";
        lastEditorStateRef.current = null;
        // Clearing a background draft must not reclaim focus from the reader.
        editor.update(() => {
          // Android can leave the sent word composing when the editor stays focused.
          $setCompositionKey(null);
          $applyChatInputText("");
          if (editor.getRootElement() !== document.activeElement) $setSelection(null);
        });
      },
    }),
    [continuousTyping, editor, syncGhostViewport]
  );

  useEffect(() => {
    const nextValue = value ?? "";
    const nextState = editorState ?? null;
    const nextDraftKey = draftKey ?? null;
    controlledValueRef.current = nextValue;
    controlledEditorStateRef.current = nextState;

    const draftKeyChanged = nextDraftKey !== lastDraftKeyRef.current;
    if (draftKeyChanged) {
      lastDraftKeyRef.current = nextDraftKey;
      pendingLocalChangeRef.current = null;
    } else {
      const pendingLocalChange = pendingLocalChangeRef.current;
      if (pendingLocalChange) {
        const controlledOwnerCaughtUp =
          nextValue === pendingLocalChange.value &&
          (nextState === null || nextState === pendingLocalChange.editorState);
        if (!controlledOwnerCaughtUp) {
          // React may commit an already-started render after Lexical has accepted
          // fresh input but before the conversation owner adopts onChange. That
          // render still carries the previous draft and must not roll the local
          // keystroke back. A draft-key change remains authoritative so switching
          // projects or conversations cannot leak a pending edit across scopes.
          return;
        }
        pendingLocalChangeRef.current = null;
        // The conversation owner drops the serialized state of whitespace-only
        // drafts. Rebuilding the same space moves the caret before it, leaving
        // a trailing space behind the next thought and blocking auto-send.
        if (continuousTyping && nextState === null && !nextValue.trim() && nextValue === lastValueRef.current) {
          lastEditorStateRef.current = null;
        }
      }
    }

    // Words can come back into the empty box by themselves (a send that failed,
    // a chat that is lost). They leave the caret behind them for a person who is
    // in the box, and don't take it from one who is typing elsewhere.
    if (nextValue !== lastValueRef.current && !lastValueRef.current.trim() && !pendingSelectEndAfterSyncRef.current) {
      if (editor.getRootElement() === document.activeElement) pendingSelectEndAfterSyncRef.current = true;
      else editor.update(() => $setSelection(null));
    }
    const stateChanged = nextState !== lastEditorStateRef.current;
    if (stateChanged || nextValue !== lastValueRef.current) clearSentRows(editor.getRootElement());
    if (stateChanged) {
      if (nextState && !applySerializedEditorState(editor, nextState)) {
        editor.update(() => $applyChatInputText(nextValue));
      } else if (!nextState) {
        editor.update(() => $applyChatInputText(nextValue));
      }
      lastEditorStateRef.current = nextState;
      lastValueRef.current = nextValue;
      if (pendingSelectEndAfterSyncRef.current) {
        pendingSelectEndAfterSyncRef.current = false;
        editor.update(() => {
          $getRoot().selectEnd();
        });
        editor.focus();
      }
      return;
    }
    if (nextValue !== lastValueRef.current) {
      editor.update(() => $applyChatInputText(nextValue));
      lastValueRef.current = nextValue;
      if (pendingSelectEndAfterSyncRef.current) {
        pendingSelectEndAfterSyncRef.current = false;
        editor.update(() => {
          $getRoot().selectEnd();
        });
        editor.focus();
      }
    }
  }, [continuousTyping, draftKey, editor, editorState, value]);

  const handleChange = useCallback(
    (nextState: EditorState) => {
      const input = editor.getRootElement();
      if (continuousTyping && input) trimSentRows(input);
      const text = nextState.read(() => $getRoot().getTextContent());
      const serialized = JSON.stringify(nextState.toJSON());
      lastValueRef.current = text;
      lastEditorStateRef.current = serialized;
      const matchesControlledState =
        text === controlledValueRef.current &&
        (controlledEditorStateRef.current === null || serialized === controlledEditorStateRef.current);
      pendingLocalChangeRef.current = matchesControlledState
        ? null
        : { value: text, editorState: serialized };
      onChange(text, serialized);
    },
    [continuousTyping, editor, onChange]
  );

  // The first software keyboard can block WebKit from focus until resize.
  // Arm its animation on touch release, before the synthetic mouse events.
  function startKeyboardLift(input: HTMLElement, touch: boolean) {
    const keyboard = document.documentElement.dataset.iphoneKeyboard;
    if (readOnly || input === document.activeElement || keyboard === undefined || input.hasAttribute("data-keyboard-tap")) return;
    if (touch && keyboard === "ready") return;
    input.dataset.keyboardTap = touch ? "first" : "";
    const cancelUnfocused = () => {
      if (input !== document.activeElement) delete input.dataset.keyboardTap;
    };
    if (touch) window.setTimeout(cancelUnfocused, 70);
    else requestAnimationFrame(cancelUnfocused);
  }

  return (
    <div className={expanded ? "relative h-full min-h-0" : padOutside ? `relative ${textPaddingClass}` : "relative"}>
      {showGhostSuggestion ? (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-10 ${continuousTyping ? "" : textPaddingClass}`}
        >
          {/* Use only whole lines of the editor's text area, including when
              the expanded composer has a fractional line of space left. */}
          <div
            ref={ghostViewportRef}
            data-testid="chat-input-ghost-suggestion"
            className={`h-full max-h-[round(down,100%,1lh)] overflow-hidden whitespace-pre-wrap break-words ${CHAT_INPUT_TYPOGRAPHY_CLASS} ${textTones.subtle}`}
          >
            <span className="invisible"><span ref={ghostSentRef} />{value}</span>
            <span className="chat-autocomplete-tail opacity-70 dark:opacity-55">{displayedGhostSuggestionRemainder}</span>
          </div>
        </div>
      ) : null}
      {showRecordingIndicator ? (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-10 overflow-hidden ${CHAT_INPUT_TYPOGRAPHY_CLASS} ${overlayPaddingClass}`}
        >
          {value.length > 0 ? (
            <span className="whitespace-pre-wrap break-words text-transparent">{value}</span>
          ) : null}
          <RecordingIndicator
            presentation="inline"
            testId="chat-input-recording-indicator"
            title={recordingIndicatorLabel ?? "Recording"}
            className="ml-0.5 translate-y-[1px] align-baseline"
          />
        </div>
      ) : null}
      <PlainTextPlugin
        contentEditable={
          <ContentEditable
            {...placeholderProps}
            id="studio-chat-input"
            data-testid="chat-input"
            data-continuous={continuousTyping || undefined}
            aria-label={ariaLabel}
            role="textbox"
            aria-multiline="true"
            aria-readonly={readOnly}
            aria-disabled={readOnly || undefined}
            // Use capture phase so Enter-to-send can prevent Lexical's newline insertion first.
            // A read-only editor discards keystrokes silently at the Lexical
            // layer; surface the attempt to the composer instead of eating it.
            onKeyDownCapture={(event) => {
              // The tag handles keyboard activation before Lexical. Never let
              // Enter on a focused tag submit the draft in React's capture phase.
              if (agentMenuAnchor(event.target)) return;
              if (readOnly) {
                onReadOnlyKeyDown?.();
                return;
              }
              onKeyDown?.(event);
            }}
            onPointerUpCapture={event => {
              if (event.isPrimary && event.pointerType === "touch") startKeyboardLift(event.currentTarget, true);
            }}
            onMouseDownCapture={event => startKeyboardLift(event.currentTarget, false)}
            onBlur={({ currentTarget, relatedTarget }) => {
              delete currentTarget.dataset.keyboardTap;
              // Lexical can restore its last caret on a later agent refresh,
              // which reopens the iOS keyboard after a tap in the transcript.
              if (relatedTarget instanceof Element && relatedTarget.closest(".chat-transcript-scroll")) {
                editor.update(() => $setSelection(null));
              }
            }}
            onScroll={showGhostSuggestion ? syncGhostViewport : undefined}
            onPaste={onPaste}
            onCompositionStartCapture={(event) => {
              composingRef.current = true;
              syncGhostViewport();
              onCompositionStart?.(event);
            }}
            onCompositionEndCapture={(event) => {
              composingRef.current = false;
              syncGhostViewport();
              onCompositionEnd?.(event);
            }}
            onInputCapture={(event) => {
              const { inputType } = event.nativeEvent as InputEvent;
              if (
                inputType === "insertText" ||
                inputType === "insertReplacementText" ||
                inputType === "insertCompositionText" ||
                inputType === "insertFromComposition" ||
                (inputType?.startsWith("delete") && !inputType.startsWith("deleteBy"))
              ) {
                onTyping?.();
              }
            }}
            // The editor is a single line at rest and auto-grows with content
            // until the per-viewport line cap, then scrolls inside. The cap is
            // an inline style so the line count stays the single source of
            // truth (see chatInputGrowth.ts).
            style={maxHeightPx === null ? undefined : {
              maxHeight: `${maxHeightPx}px`,
              // A landscape keyboard can leave room for only one line.
              minHeight: continuousTyping ? `min(2lh, ${maxHeightPx}px)` : undefined,
            }}
            data-max-height-px={maxHeightPx ?? undefined}
            className={`relative z-0 w-full overflow-auto whitespace-pre-wrap break-words outline-none ${CHAT_INPUT_TYPOGRAPHY_CLASS} ${textTones.primary} ${editorBoxClass} ${padOutside ? "" : textPaddingClass} ${
              readOnly ? "cursor-not-allowed opacity-60" : ""
            }`}
          />
        }
        ErrorBoundary={({ children }) => <>{children}</>}
      />
      <OnChangePlugin ignoreSelectionChange onChange={handleChange} />
      <HistoryPlugin />
      {/* Continuous routing validates literal @handles against the chat roster.
          Converting them to rich nodes would invalidate the exact draft offsets. */}
      {!continuousTyping && (
        <AssistantMentionsPlugin
          agentHandles={agentHandles}
          agentProfiles={agentProfiles}
          mentionableUsers={mentionableUsers}
        />
      )}
      <SlashCommandsPlugin />
    </div>
  );
}

const ChatInputEditorWithRef = forwardRef(ChatInputEditor);

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(function ChatInput(
  {
    value,
    editorState,
    draftKey,
    placeholder,
    ariaLabel,
    ghostSuggestionRemainder,
    pendingPrefix,
    continuousTyping,
    agentHandles,
    agentMentionMenu,
    agentProfiles,
    mentionableUsers,
    onChange,
    onKeyDown,
    onPaste,
    onTyping,
    onCompositionStart,
    onCompositionEnd,
    recordingIndicatorActive,
    recordingIndicatorLabel,
    compact,
    compactViewport,
    compactTextHeight,
    expanded,
    readOnly,
    onReadOnlyKeyDown,
  },
  ref
) {
  const initialStateRef = useRef({ value, editorState });
  const initialConfig = useMemo(
    () => ({
      namespace: "instafy-chat-input",
      nodes: [AssistantMentionNode, AgentMentionNode, UserMentionNode],
      onError: (error: Error) => {
        throw error;
      },
      editorState: (editor: LexicalEditor) => {
        const initialValue = initialStateRef.current.value ?? "";
        const initialEditorState = initialStateRef.current.editorState ?? null;
        if (initialEditorState && applySerializedEditorState(editor, initialEditorState)) {
          return;
        }
        editor.update(() => $applyChatInputText(initialValue));
      }
    }),
    []
  );

  return (
    <LexicalComposer initialConfig={initialConfig}>
      <ChatInputEditorWithRef
        ref={ref}
        value={value}
        editorState={editorState}
        draftKey={draftKey}
        placeholder={placeholder}
        ariaLabel={ariaLabel}
        ghostSuggestionRemainder={ghostSuggestionRemainder}
        pendingPrefix={pendingPrefix}
        continuousTyping={continuousTyping}
        agentHandles={agentHandles}
        agentMentionMenu={agentMentionMenu}
        agentProfiles={agentProfiles}
        mentionableUsers={mentionableUsers}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onTyping={onTyping}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        recordingIndicatorActive={recordingIndicatorActive}
        recordingIndicatorLabel={recordingIndicatorLabel}
        compact={compact}
        compactViewport={compactViewport}
        compactTextHeight={compactTextHeight}
        expanded={expanded}
        readOnly={readOnly}
        onReadOnlyKeyDown={onReadOnlyKeyDown}
      />
    </LexicalComposer>
  );
});
