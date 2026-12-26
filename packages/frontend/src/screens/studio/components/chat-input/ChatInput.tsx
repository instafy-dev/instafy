import { Capacitor } from "@capacitor/core";
import type { ClipboardEvent, KeyboardEvent } from "react";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ContentEditable, type ContentEditableProps } from "@lexical/react/LexicalContentEditable";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { EditorState, LexicalEditor } from "lexical";
import { $getRoot, $getSelection, $isRangeSelection, $setCompositionKey, $setSelection } from "lexical";
import { RecordingIndicator } from "../RecordingIndicator";
import { textTones } from "../../../../styles/typography";
import { AgentMentionNode } from "./AgentMentionNode";
import { AssistantMentionNode } from "./AssistantMentionNode";
import { $applyChatInputText } from "./chatInputState";
import { AssistantMentionsPlugin, type MentionAgentProfile } from "./AssistantMentionsPlugin";
import { formatGhostSuggestionRemainderForDisplay } from "./ghostSuggestionDisplay";
import { SlashCommandsPlugin } from "./SlashCommandsPlugin";
import { UserMentionNode } from "./UserMentionNode";
import { agentMenuAnchor, useAgentMentionTriggers, type AgentMentionMenuTrigger } from "./useAgentMentionTriggers";
import {
  CHAT_INPUT_CONTROL_HEIGHT_CLASS,
  CHAT_INPUT_TYPOGRAPHY_CLASS,
  CHAT_INPUT_OVERLAY_TOP_CLASS,
  CHAT_INPUT_VERTICAL_PADDING_CLASS,
  resolveChatInputMaxHeightPx,
} from "./chatInputGrowth";
import { useCoarsePointer } from "../../../../hooks/useCoarsePointer";
import type { ControllerProjectMember } from "../../../../sdk/instafy";
import { installBrowserUseVirtualClipboardForAutomation } from "./browserUseVirtualClipboard";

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
  clear: () => void;
};

type ChatInputProps = {
  draftKey?: string | null;
  value: string;
  editorState: string | null;
  placeholder: string;
  ariaLabel?: string;
  ghostSuggestionRemainder?: string | null;
  agentHandles: string[];
  agentMentionMenu?: AgentMentionMenuTrigger;
  agentProfiles?: MentionAgentProfile[];
  mentionableUsers?: ControllerProjectMember[];
  onChange: (nextValue: string, editorState: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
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
    agentHandles,
    agentMentionMenu,
    agentProfiles,
    mentionableUsers,
    onChange,
    onKeyDown,
    onPaste,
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
  const padOutside = compactTextHeight !== undefined;
  const editorBoxClass = expanded
    ? "h-full min-h-0"
    : compact
    ? "min-h-7 max-h-24"
    : padOutside ? "min-h-5" : CHAT_INPUT_CONTROL_HEIGHT_CLASS;
  const overlayTopClass = compact ? "top-1 sm:top-0.5" : CHAT_INPUT_OVERLAY_TOP_CLASS;
  const overlayPaddingClass = compact ? "py-1 sm:py-0.5" : CHAT_INPUT_VERTICAL_PADDING_CLASS;
  const maxHeightPx = expanded || compact ? null : compactTextHeight ?? resolveChatInputMaxHeightPx({ compactViewport, coarsePointer });
  const showGhostSuggestion = !showRecordingIndicator && Boolean(ghostSuggestionRemainder && ghostSuggestionRemainder.length > 0);
  const displayedGhostSuggestionRemainder = showGhostSuggestion
    ? formatGhostSuggestionRemainderForDisplay(ghostSuggestionRemainder ?? "")
    : "";

  const ghostViewportRef = useRef<HTMLDivElement>(null);
  const syncGhostViewport = useCallback(() => {
    const input = editor.getRootElement();
    const preview = ghostViewportRef.current;
    if (!input || !preview) return;

    // Keep the fractional layout width: rounding it to clientWidth can
    // wrap a long prefix differently. Subtract only a classic scrollbar.
    const scrollbarWidth = input.offsetWidth - input.clientWidth;
    preview.style.width = scrollbarWidth ? `calc(100% - ${scrollbarWidth}px)` : "";
    preview.scrollTop = input.scrollTop;
    // Suggestions belong at the end of the draft. Scrolling back to read
    // earlier lines must not paint a fragment against the bottom edge.
    preview.style.visibility = input.scrollHeight - input.clientHeight - input.scrollTop > 1 ? "hidden" : "";
  }, [editor]);

  useLayoutEffect(() => {
    if (!showGhostSuggestion) return;
    syncGhostViewport();
    const input = editor.getRootElement();
    if (!input || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncGhostViewport);
    observer.observe(input);
    return () => observer.disconnect();
  }, [editor, showGhostSuggestion, syncGhostViewport]);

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
    [editor]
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
  }, [draftKey, editor, editorState, value]);

  const handleChange = useCallback(
    (nextState: EditorState) => {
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
    [onChange]
  );

  return (
    <div className={expanded ? "relative h-full min-h-0" : padOutside ? `relative ${textPaddingClass}` : "relative"}>
      {showGhostSuggestion ? (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-10 ${textPaddingClass}`}
        >
          {/* Use only whole lines of the editor's text area, including when
              the expanded composer has a fractional line of space left. */}
          <div
            ref={ghostViewportRef}
            data-testid="chat-input-ghost-suggestion"
            className={`h-full max-h-[round(down,100%,1lh)] overflow-hidden whitespace-pre-wrap break-words ${CHAT_INPUT_TYPOGRAPHY_CLASS} ${textTones.subtle}`}
          >
            <span className="invisible">{value}</span>
            <span className="opacity-70 dark:opacity-45">{displayedGhostSuggestionRemainder}</span>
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
            onBlur={({ relatedTarget }) => {
              // Lexical can restore its last caret on a later agent refresh,
              // which reopens the iOS keyboard after a tap in the transcript.
              if (relatedTarget instanceof Element && relatedTarget.closest(".chat-transcript-scroll")) {
                editor.update(() => $setSelection(null));
              }
            }}
            onScroll={showGhostSuggestion ? syncGhostViewport : undefined}
            onPaste={onPaste}
            // The editor is a single line at rest and auto-grows with content
            // until the per-viewport line cap, then scrolls inside. The cap is
            // an inline style so the line count stays the single source of
            // truth (see chatInputGrowth.ts).
            style={maxHeightPx === null ? undefined : { maxHeight: `${maxHeightPx}px` }}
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
      <AssistantMentionsPlugin
        agentHandles={agentHandles}
        agentProfiles={agentProfiles}
        mentionableUsers={mentionableUsers}
      />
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
    agentHandles,
    agentMentionMenu,
    agentProfiles,
    mentionableUsers,
    onChange,
    onKeyDown,
    onPaste,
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
        agentHandles={agentHandles}
        agentMentionMenu={agentMentionMenu}
        agentProfiles={agentProfiles}
        mentionableUsers={mentionableUsers}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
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
