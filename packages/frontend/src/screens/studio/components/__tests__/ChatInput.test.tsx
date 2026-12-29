// @vitest-environment jsdom

import { Capacitor } from "@capacitor/core";
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInput, type AgentMentionMenuTrigger, type ChatInputHandle } from "../chat-input/ChatInput";
import { $createUserMentionNode } from "../chat-input/UserMentionNode";
import { $getRoot, $getSelection, getNearestEditorFromDOMNode, HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG, UNDO_COMMAND } from "lexical";
import {
  CHAT_INPUT_CONTROL_HEIGHT_CLASS,
  CHAT_INPUT_LINE_HEIGHT_PX,
  CHAT_INPUT_OVERLAY_TOP_CLASS,
  CHAT_INPUT_VERTICAL_PADDING_CLASS,
  resolveChatInputMaxHeightPx,
} from "../chat-input/chatInputGrowth";
import { COARSE_POINTER_MEDIA_QUERY } from "../../../../hooks/useCoarsePointer";

describe("ChatInput", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has no geometry for Lexical to scroll the caret into view with.
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.restoreAllMocks();
    (window as typeof window & { __browserUseFakeClipboardCleanup?: () => void }).__browserUseFakeClipboardCleanup?.();
    container.remove();
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderDraft(value: string) {
    const ref = createRef<ChatInputHandle>();
    const callbacks = {
      onChange: vi.fn(),
      onKeyDown: vi.fn(),
      onTyping: vi.fn(),
      onCompositionStart: vi.fn(),
      onCompositionEnd: vi.fn(),
    };
    await act(async () => {
      root.render(
        <ChatInput
          ref={ref}
          continuousTyping
          value={value}
          editorState={null}
          agentHandles={[]}
          placeholder="Ask Octo"
          {...callbacks}
        />,
      );
    });
    const input = container.querySelector<HTMLDivElement>('[data-testid="chat-input"]')!;
    const select = (start: number, end = start) => {
      const text = input.querySelector("[data-lexical-text]")!.firstChild!;
      window.getSelection()!.setBaseAndExtent(text, start, text, end);
    };
    return { input, select, handle: ref.current!, ...callbacks };
  }

  it("respects a one-line compact viewport and restores normal growth when auto-send ends", async () => {
    const renderMode = (enabled: boolean) => act(async () => {
      root.render(<ChatInput value="" editorState={null} agentHandles={[]} placeholder="Write"
        compactViewport compactTextHeight={CHAT_INPUT_LINE_HEIGHT_PX} continuousTyping={enabled}
        onChange={vi.fn()} onKeyDown={vi.fn()} />);
    });
    await renderMode(true);
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    expect(input.style.minHeight).toBe(`min(2lh, ${CHAT_INPUT_LINE_HEIGHT_PX}px)`);
    expect(input.style.maxHeight).toBe(`${CHAT_INPUT_LINE_HEIGHT_PX}px`);
    await renderMode(false);
    expect(input.style.minHeight).toBe("");
    expect(input.hasAttribute("data-continuous")).toBe(false);
  });

  it("only sends from the end of a focused draft and consumes only the acknowledged text", async () => {
    const prefix = "Change the theme.";
    const suffix = "Keep the 🌙 icon";
    const draft = prefix + " " + suffix;
    const { handle, input, select, onChange } = await renderDraft(draft);
    expect(handle.canSendPrefix(prefix)).toBe(false);
    await act(async () => input.focus());
    select(4);
    expect(handle.canSendPrefix(prefix)).toBe(false);
    select(4, draft.length);
    expect(handle.canSendPrefix(prefix)).toBe(false);
    select(draft.length);
    expect(handle.canSendPrefix(prefix)).toBe(true);
    expect(handle.canSendPrefix("Change the the")).toBe(false);
    expect(handle.consumePrefix("Change the the")).toBe(false);
    expect(handle.consumePrefix("Previous draft.")).toBe(false);
    expect(input.textContent).toBe(draft);
    await act(async () => {
      expect(handle.consumePrefix(prefix)).toBe(true);
    });
    expect(onChange.mock.lastCall?.[0]).toBe(suffix);
    expect(input.textContent).toBe(suffix);
    expect(window.getSelection()?.anchorOffset).toBe(suffix.length);
    expect(handle.canSendPrefix(suffix)).toBe(true);
    await act(async () => {
      expect(handle.consumePrefix(suffix)).toBe(true);
    });
    expect(input.textContent).toBe("");
    expect(onChange.mock.lastCall?.[0]).toBe("");
  });

  it("preserves suffix selections and never steals focus back on a later acknowledgment", async () => {
    const { input, handle, select } = await renderDraft("First. Second.  Third.");
    await act(async () => input.focus());
    select(13, 7);
    await act(async () => {
      expect(handle.consumePrefix("First.")).toBe(true);
    });
    expect(window.getSelection()?.anchorOffset).toBe(6);
    expect(window.getSelection()?.focusOffset).toBe(0);
    const button = container.appendChild(document.createElement("button"));
    await act(async () => button.focus());
    await act(async () => {
      expect(handle.consumePrefix("Second.")).toBe(true);
    });
    expect(input.textContent).toBe(" Third.");
    expect(document.activeElement).toBe(button);
  });

  it("reports live edits from an initially empty composer and keeps sent text out of undo", async () => {
    const { handle, input, onChange } = await renderDraft("");
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => undefined);
    await act(async () => handle.acceptGhostSuggestion("First. Next"));
    onChange.mockClear();
    await act(async () => {
      expect(handle.consumePrefix("First.")).toBe(true);
      expect(onChange.mock.lastCall?.[0]).toBe("Next");
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
    });
    expect(input.textContent).toBe("Next");
  });

  it.each(["First.\nNext", "First. @octo"])("leaves non-plain drafts untouched (%s)", async (value) => {
    const { handle, input } = await renderDraft(value);
    expect(handle.consumePrefix("First.")).toBe(false);
    expect(input.textContent).toContain("First.");
  });

  it("blocks composition and distinguishes typed edits from pasted, dropped or restored text", async () => {
    const { handle, input, onCompositionStart, onCompositionEnd, onTyping } = await renderDraft("Hello.");
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    expect(onCompositionStart).toHaveBeenCalledOnce();
    expect(handle.canSendPrefix("Hello.")).toBe(false);
    expect(handle.consumePrefix("Hello.")).toBe(false);
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    expect(onCompositionEnd).toHaveBeenCalledOnce();
    const edit = (inputType: string) => input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
    await act(async () => {
      for (const kind of ["insertFromPaste", "insertFromDrop", "historyUndo", "historyRedo"]) edit(kind);
    });
    expect(onTyping).not.toHaveBeenCalled();
    await act(async () => {
      edit("insertText");
      edit("deleteContentBackward");
    });
    expect(onTyping).toHaveBeenCalledTimes(2);
  });

  it("installs the Browser Use virtual clipboard shim for dev automation", async () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();

    await act(async () => {
      root.render(
        <ChatInput
          value=""
          editorState={null}
          placeholder="Ask for something..."
          agentHandles={[]}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />,
      );
    });

    expect((window as typeof window & { __browserUseFakeClipboard?: { installed?: boolean } }).__browserUseFakeClipboard?.installed).toBe(
      true,
    );
    expect((navigator.clipboard as Navigator["clipboard"] & { __browserUseFakeClipboard?: boolean }).__browserUseFakeClipboard).toBe(true);

    await navigator.clipboard.writeText("clipboard smoke");

    await expect(navigator.clipboard.readText()).resolves.toBe("clipboard smoke");
    expect(container.querySelector('[data-testid="chat-input"]')).not.toBeNull();
  });

  it("announces the selected reply recipient without resetting the draft", async () => {
    const renderInput = async (ariaLabel?: string) => act(async () => {
      root.render(<ChatInput value="aurora" editorState={null} placeholder="Your reply…"
        ariaLabel={ariaLabel} agentHandles={[]} onChange={vi.fn()} onKeyDown={vi.fn()} />);
    });
    await renderInput();
    expect(container.querySelector('[data-testid="chat-input"]')?.getAttribute("aria-label")).toBe("Ask Octo");
    await renderInput("Reply to Moon poem");
    const input = container.querySelector('[data-testid="chat-input"]');
    expect(input?.getAttribute("aria-label")).toBe("Reply to Moon poem");
    expect(input?.textContent).toBe("aurora");
    await renderInput();
    expect(input?.getAttribute("aria-label")).toBe("Ask Octo");
    expect(input?.textContent).toBe("aurora");
  });

  it("opens options from a tagged agent without moving focus, changing the draft or sending", async () => {
    const onOpen = vi.fn();
    const onChange = vi.fn();
    const onKeyDown = vi.fn();
    const handles = new Map([["octo", ""], ["ben", "Read only"]]);
    const agentHandles = ["ben"];
    const render = (agentMentionMenu?: AgentMentionMenuTrigger) => act(async () => {
      root.render(<ChatInput value="@octo ask @ben for help" editorState={null} placeholder="Write"
        agentHandles={agentHandles} agentMentionMenu={agentMentionMenu} onChange={onChange} onKeyDown={onKeyDown} />);
    });
    await render({ handles, active: null, onOpen });
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    const draft = editor.getEditorState().toJSON();
    const octo = input.querySelector<HTMLElement>('[aria-label="Options for @octo"]')!;
    const ben = input.querySelector<HTMLElement>('[aria-label="Options for @ben, Read only"]')!;
    expect(ben).not.toBeNull();
    expect(ben.getAttribute("role")).toBe("button");
    expect(ben.tabIndex).toBe(0);
    expect(ben.getAttribute("aria-haspopup")).toBe("dialog");
    expect(ben.getAttribute("aria-expanded")).toBe("false");
    const pointerDown = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
    await act(async () => {
      ben.dispatchEvent(pointerDown);
      ben.click();
    });
    expect(pointerDown.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(input);
    expect(onOpen).toHaveBeenCalledWith("ben", ben, expect.any(Function));
    await render({ handles, active: ben, onOpen });
    expect(ben.getAttribute("aria-expanded")).toBe("true");
    expect(octo.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { octo.focus(); });
    expect(document.activeElement).toBe(octo);
    for (const key of ["Enter", " "]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { octo.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
      expect(onOpen).toHaveBeenLastCalledWith("octo", octo, expect.any(Function));
    }
    expect(onOpen).toHaveBeenCalledTimes(3);
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(editor.getEditorState().toJSON()).toEqual(draft);
    expect(input.textContent).toBe("@octo ask @ben for help");
    await render({ handles: new Map([["ben", ""]]), active: null, onOpen });
    expect(ben.getAttribute("aria-label")).toBe("Options for @ben");
    expect(octo.hasAttribute("role")).toBe(false);
    await render();
    expect(ben.hasAttribute("tabindex")).toBe(false);
    expect(ben.hasAttribute("aria-haspopup")).toBe(false);
    await act(async () => { ben.click(); });
    expect(onOpen).toHaveBeenCalledTimes(3);
  });

  it("follows newly typed agent nodes and leaves matching human mentions and editor keys alone", async () => {
    const onOpen = vi.fn();
    const onKeyDown = vi.fn();
    const menu = { handles: new Map([["ben", ""], ["octo", ""]]), active: null, onOpen };
    await act(async () => {
      root.render(<ChatInput value="" editorState={null} placeholder="Write"
        agentHandles={["ben"]} agentMentionMenu={menu} onChange={vi.fn()} onKeyDown={onKeyDown} />);
    });
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    await act(async () => {
      editor.update(() => {
        const selection = $getRoot().selectEnd();
        selection.insertText("@ben ask ");
        selection.insertNodes([$createUserMentionNode({ handle: "ben", userId: "human", displayName: "Ben" })]);
      });
    });
    const tags = Array.from(input.querySelectorAll("span")).filter(span => span.textContent === "@ben");
    expect(tags).toHaveLength(2);
    expect(tags[0].getAttribute("role")).toBe("button");
    expect(tags[1].hasAttribute("role")).toBe(false);
    await act(async () => {
      tags[1].click();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(onKeyDown).toHaveBeenCalledOnce();
    await act(async () => {
      editor.update(() => $getRoot().selectEnd().insertText(" ok"));
    });
    expect(input.textContent).toBe("@ben ask @ben ok");
    // Select the last letter first. A collapsed deletion would use the
    // native Selection.modify API, which jsdom doesn't implement.
    await act(async () => {
      editor.update(() => {
        const selection = $getRoot().selectEnd();
        selection.focus.set(selection.anchor.key, selection.anchor.offset - 1, selection.anchor.type);
      });
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Backspace", bubbles: true, cancelable: true,
      }));
    });
    expect(input.textContent).toBe("@ben ask @ben o");
    expect(onOpen).not.toHaveBeenCalled();
    await act(async () => { tags[0].click(); });
    const edit = onOpen.mock.calls[0][2];
    await act(async () => { edit({ quote: "> original reply" }); });
    await act(async () => { edit({ recipient: "octo" }); });
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe("@octo ask @ben o\n> original reply");
    expect(JSON.stringify(editor.getEditorState().toJSON())).toContain('"userId":"human"');
  });

  it("opens on a touch release without requiring a click and ignores scrolling", async () => {
    const onOpen = vi.fn();
    const menu = { handles: new Map([["octo", ""]]), active: null, onOpen };
    await act(async () => {
      root.render(<ChatInput value="@octo help" editorState={null} placeholder="Write"
        agentHandles={[]} agentMentionMenu={menu} onChange={vi.fn()} onKeyDown={vi.fn()} />);
    });
    const tag = container.querySelector<HTMLElement>('[aria-label="Options for @octo"]')!;
    const touch = (distance: number) => {
      const start = { identifier: 1, clientX: 20, clientY: 10 };
      tag.dispatchEvent(Object.assign(new Event("touchstart", { bubbles: true }), { touches: [start] }));
      const end = Object.assign(new Event("touchend", { bubbles: true, cancelable: true }), {
        touches: [], changedTouches: [{ ...start, clientY: 10 + distance }],
      });
      tag.dispatchEvent(end);
      return end.defaultPrevented;
    };
    expect(touch(60)).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
    expect(touch(2)).toBe(true);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("octo", tag, expect.any(Function));
  });

  it("prepends a selection quote without replacing the draft or flattening mentions", async () => {
    const ref = createRef<ChatInputHandle>();
    await act(async () => root.render(
      <ChatInput ref={ref} value={"First line\nSecond line"} editorState={null} placeholder="Write"
        agentHandles={[]} onChange={vi.fn()} onKeyDown={vi.fn()} />,
    ));
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    await act(async () => editor.update(() => {
      $getRoot().selectEnd().insertNodes([$createUserMentionNode({ handle: "ben", userId: "human", displayName: "Ben" })]);
    }, { tag: SKIP_DOM_SELECTION_TAG }));
    await act(async () => ref.current!.prependQuote("> Selected text\n\n"));
    expect(editor.getEditorState().read(() => $getRoot().getTextContent()))
      .toBe("> Selected text\n\nFirst line\nSecond line@ben");
    expect(JSON.stringify(editor.getEditorState().toJSON())).toContain('"userId":"human"');
  });

  it("appends reviewed measurements to the draft without flattening a tagged person", async () => {
    const ref = createRef<ChatInputHandle>();
    await act(async () => root.render(
      <ChatInput ref={ref} value="Ask " editorState={null} placeholder="Write"
        agentHandles={[]} onChange={vi.fn()} onKeyDown={vi.fn()} />,
    ));
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    await act(async () => editor.update(() => {
      $getRoot().selectEnd().insertNodes([$createUserMentionNode({ handle: "ben", userId: "human", displayName: "Ben" })]);
    }, { tag: SKIP_DOM_SELECTION_TAG }));
    await act(async () => ref.current!.appendDraftText("Outer width 980 mm."));
    expect(editor.getEditorState().read(() => $getRoot().getTextContent())).toBe("Ask @ben\nOuter width 980 mm.");
    expect(JSON.stringify(editor.getEditorState().toJSON())).toContain('"userId":"human"');
  });

  it("ends IME composition before typing the next draft", async () => {
    const ref = createRef<ChatInputHandle>();
    await act(async () => root.render(
      <ChatInput ref={ref} value="Ready" editorState={null} placeholder="Write"
        agentHandles={[]} onChange={vi.fn()} onKeyDown={vi.fn()} />,
    ));
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    await act(async () => editor.update(() => {
      $getRoot().selectEnd();
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    }, { tag: SKIP_DOM_SELECTION_TAG }));
    expect(editor.isComposing()).toBe(true);
    await act(async () => ref.current!.clear());
    expect(editor.isComposing()).toBe(false);
  });

  it.each(["", "!"])("keeps the transcript focused after a mention refresh with final edit %j", async edit => {
    const onChange = vi.fn();
    const render = (agentHandles: string[]) => act(async () => root.render(
      <ChatInput value="Plan a trip" editorState={null} placeholder="Write"
        agentHandles={agentHandles} onChange={onChange} onKeyDown={vi.fn()} />,
    ));
    await render([]);
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    const transcript = document.createElement("div");
    transcript.className = "chat-transcript-scroll";
    transcript.tabIndex = -1;
    container.appendChild(transcript);
    const text = input.querySelector("[data-lexical-text]")!.firstChild!;
    const selection = window.getSelection()!;
    await act(async () => {
      input.focus();
      selection.collapse(text, text.textContent!.length);
      editor.update(() => { $getRoot().selectEnd(); });
    });
    onChange.mockClear();
    await act(async () => {
      if (edit) editor.update(() => { $getRoot().selectEnd().insertText(edit); });
      transcript.focus();
    });
    selection.collapse(transcript, 0);

    // Writing the old selection back into the editor reopens the iOS keyboard.
    await render(["guide"]);
    expect(selection.anchorNode).toBe(transcript);
    expect(document.activeElement).toBe(transcript);
    expect(input.textContent).toBe("Plan a trip" + edit);
    if (edit) expect(onChange).toHaveBeenCalledWith("Plan a trip!", expect.any(String));
    else expect(onChange).not.toHaveBeenCalled();
  });

  it("does not bring focus back when sending after dismissing the keyboard", async () => {
    const ref = createRef<ChatInputHandle>();
    await act(async () => root.render(
      <ChatInput ref={ref} value="Ready" editorState={null} placeholder="Write"
        agentHandles={[]} onChange={vi.fn()} onKeyDown={vi.fn()} />,
    ));
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    // Lexical can retain a selection even after the DOM has lost focus.
    await act(async () => editor.update(() => { $getRoot().selectEnd(); }, { tag: SKIP_DOM_SELECTION_TAG }));
    await act(async () => ref.current!.clear());
    expect(input.textContent).toBe("");
    expect(editor.getEditorState().read($getSelection)).toBeNull();
    expect(document.activeElement).not.toBe(input);
  });

  it("leaves the caret behind words that come back into the empty box while the person is in it", async () => {
    let setDraft!: (draft: { value: string; editorState: string | null }) => void;
    function Box() {
      const [draft, set] = useState<{ value: string; editorState: string | null }>({ value: "", editorState: null });
      setDraft = set;
      return <ChatInput {...draft} placeholder="Write" agentHandles={[]}
        onChange={(value, editorState) => set({ value, editorState })} onKeyDown={vi.fn()} />;
    }
    await act(async () => root.render(<Box />));
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const editor = getNearestEditorFromDOMNode(input)!;
    const comeBack = (value: string, editorState: string | null = null) => act(async () => setDraft({ value, editorState }));
    const typeOn = () => act(async () => editor.update(() => { $getSelection()?.insertText("!"); }));
    await act(async () => input.focus());
    await comeBack("See you at six");
    await typeOn();
    expect(input.textContent).toBe("See you at six!");
    // So do words that kept their tags.
    const saved = JSON.stringify(editor.getEditorState().toJSON());
    await comeBack("");
    expect(input.textContent).toBe("");
    await comeBack("See you at six!", saved);
    await typeOn();
    expect(input.textContent).toBe("See you at six!!");
    // They take nobody out of another field.
    await comeBack("");
    const search = document.createElement("input");
    container.append(search);
    await act(async () => search.focus());
    await comeBack("See you at six");
    expect(input.textContent).toBe("See you at six");
    expect(document.activeElement).toBe(search);
    expect(input.contains(window.getSelection()!.anchorNode)).toBe(false);
  });

  it("clears visible editor text when the controlled draft resets", async () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();

    await act(async () => {
      root.render(
        <ChatInput
          value="/goal count to 3"
          editorState={null}
          placeholder="Ask for something..."
          agentHandles={[]}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />,
      );
    });

    const input = container.querySelector('[data-testid="chat-input"]');
    expect(input?.textContent).toBe("/goal count to 3");

    await act(async () => {
      root.render(
        <ChatInput
          value=""
          editorState={null}
          placeholder="Ask for something..."
          agentHandles={[]}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />,
      );
    });

    expect(input?.textContent).toBe("");
  });

  it("preserves a local edit across a stale controlled rerender", async () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();
    const inputRef = createRef<ChatInputHandle>();
    const staleEmptyEditorState = JSON.stringify({
      root: {
        children: [
          {
            children: [],
            direction: null,
            format: "",
            indent: 0,
            type: "paragraph",
            version: 1,
            textFormat: 0,
            textStyle: "",
          },
        ],
        direction: null,
        format: "",
        indent: 0,
        type: "root",
        version: 1,
      },
    });

    const renderInput = async ({
      value = "",
      editorState = null,
      placeholder,
      draftKey = "project-a:conversation-a",
    }: {
      value?: string;
      editorState?: string | null;
      placeholder: string;
      draftKey?: string;
    }) => {
      await act(async () => {
        root.render(
          <ChatInput
            ref={inputRef}
            draftKey={draftKey}
            value={value}
            editorState={editorState}
            placeholder={placeholder}
            agentHandles={[]}
            onChange={onChange}
            onKeyDown={onKeyDown}
          />,
        );
      });
    };

    await renderInput({ placeholder: "Ask for something..." });
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => undefined);

    await act(async () => {
      inputRef.current?.acceptGhostSuggestion("Draft survives");
    });

    const input = container.querySelector('[data-testid="chat-input"]');
    expect(input?.textContent).toBe("Draft survives");
    expect(onChange).toHaveBeenCalled();

    const [nextValue, nextEditorState] = onChange.mock.lastCall as [string, string];

    // An older controlled snapshot can land before the owner adopts the
    // Lexical change. Its stale serialized state must not roll the edit back.
    await renderInput({
      editorState: staleEmptyEditorState,
      placeholder: "Ask Octo...",
    });
    expect(input?.textContent).toBe("Draft survives");

    await renderInput({
      value: nextValue,
      editorState: nextEditorState,
      placeholder: "Ask Octo...",
    });
    expect(input?.textContent).toBe("Draft survives");

    // Once the local edit is acknowledged, a real controlled reset remains
    // authoritative.
    await renderInput({
      editorState: staleEmptyEditorState,
      placeholder: "Ask Octo...",
    });
    expect(input?.textContent).toBe("");

    await act(async () => {
      inputRef.current?.acceptGhostSuggestion("Do not leak");
    });
    expect(input?.textContent).toBe("Do not leak");

    // A project or conversation switch deliberately discards an unacknowledged
    // local draft so it cannot leak into the next chat scope.
    await renderInput({
      draftKey: "project-a:conversation-b",
      editorState: staleEmptyEditorState,
      placeholder: "Ask Octo...",
    });
    expect(input?.textContent).toBe("");
  });

  it("acknowledges whitespace drafts whose controlled editor state is normalized to null", async () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();
    const inputRef = createRef<ChatInputHandle>();

    const renderInput = async (value: string, editorState: string | null) => {
      await act(async () => {
        root.render(
          <ChatInput
            ref={inputRef}
            draftKey="project-a:conversation-a"
            value={value}
            editorState={editorState}
            placeholder="Ask Octo..."
            agentHandles={[]}
            onChange={onChange}
            onKeyDown={onKeyDown}
          />,
        );
      });
    };

    await renderInput("", null);

    const nodePrototype = Node.prototype as Node & {
      getBoundingClientRect?: () => DOMRect;
    };
    const originalGetBoundingClientRect = nodePrototype.getBoundingClientRect;
    nodePrototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    try {
      await act(async () => {
        inputRef.current?.acceptGhostSuggestion("  ");
      });
    } finally {
      if (originalGetBoundingClientRect) {
        nodePrototype.getBoundingClientRect = originalGetBoundingClientRect;
      } else {
        delete nodePrototype.getBoundingClientRect;
      }
    }

    const input = container.querySelector('[data-testid="chat-input"]');
    expect(input?.textContent).toBe("  ");

    // Conversation state intentionally drops the serialized Lexical state for
    // whitespace-only drafts. Matching text is therefore the acknowledgement.
    await renderInput("  ", null);
    expect(input?.textContent).toBe("  ");

    // Once acknowledged, a same-conversation programmatic draft remains
    // authoritative (CTA, voice transcript, slash command, and similar flows).
    await renderInput("Suggested next step", null);
    expect(input?.textContent).toBe("Suggested next step");
  });

  it("keeps an Auto completion outside sent and editable text until it is visible and accepted", async () => {
    const ref = createRef<ChatInputHandle>();
    const onChange = vi.fn();
    const value = "explain how";
    await act(async () => {
      root.render(<ChatInput ref={ref} value={value} continuousTyping editorState={null} agentHandles={[]}
        placeholder="Ask" ghostSuggestionRemainder=" to cache" onChange={onChange} onKeyDown={vi.fn()} />);
    });
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const ghost = container.querySelector<HTMLElement>('[data-testid="chat-input-ghost-suggestion"]')!;
    expect(input.textContent).toBe(value);
    expect(ghost.textContent).toContain("to cache");
    await act(async () => { input.firstElementChild!.setAttribute("data-sent-text", "sent "); });
    expect(ghost.textContent).toBe("sent " + value + "\u00A0to cache");
    expect(input.textContent).toBe(value);
    await act(async () => { input.focus(); });
    const text = input.querySelector("[data-lexical-text]")!.firstChild!;
    const rect = new DOMRect(0, 0, 150, 20);
    vi.spyOn(ghost, "getBoundingClientRect").mockReturnValue(rect);
    const lines = vi.spyOn(ghost.lastElementChild!, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
    window.getSelection()!.collapse(text, 1);
    expect(ref.current!.canAcceptGhostSuggestion!()).toBe(false);
    window.getSelection()!.collapse(text, value.length);
    lines.mockReturnValueOnce([rect, new DOMRect(0, 20, 90, 20)] as unknown as DOMRectList);
    expect(ref.current!.canAcceptGhostSuggestion!()).toBe(false);
    expect(ghost.style.visibility).toBe("hidden");
    expect(ref.current!.canAcceptGhostSuggestion!()).toBe(true);
    await act(async () => { ref.current!.acceptGhostSuggestion(" to cache"); });
    expect(input.textContent).toBe("explain how to cache");
    expect(onChange).toHaveBeenLastCalledWith("explain how to cache", expect.any(String));
  });

  it("keeps a multiline suggestion separate from the editable draft", async () => {
    await act(async () => {
      root.render(
        <ChatInput
          value="A wrapped starter prompt"
          editorState={null}
          placeholder="Ask for something..."
          ghostSuggestionRemainder={"\nFirst follow-up\nSecond follow-up"}
          agentHandles={[]}
          onChange={vi.fn()}
          onKeyDown={vi.fn()}
        />,
      );
    });

    const ghost = container.querySelector('[data-testid="chat-input-ghost-suggestion"]');
    expect(ghost?.textContent).toBe("A wrapped starter prompt\nFirst follow-up\nSecond follow-up");
    expect(ghost?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-input"]')?.textContent).toBe("A wrapped starter prompt");
  });

  it("sizes the one-row editor to the composer controls and folds the padding into its line cap", async () => {
    // The controls beside the editor are 36px on a fine pointer; the editor
    // pads (36 − 20) / 2 = 8px each side of its 20px line so one line — and
    // the last line of a wrapped draft — sits on the control centres, and
    // its placeholder starts on that first line. The pixel cap is the line
    // cap plus both paddings.
    await act(async () => {
      root.render(
        <ChatInput
          value=""
          editorState={null}
          placeholder="Ask for something..."
          agentHandles={[]}
          onChange={vi.fn()}
          onKeyDown={vi.fn()}
        />,
      );
    });

    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]');
    expect(input).not.toBeNull();
    const inputTokens = (input?.className ?? "").split(/\s+/);
    for (const token of [
      ...CHAT_INPUT_CONTROL_HEIGHT_CLASS.split(/\s+/),
      ...CHAT_INPUT_VERTICAL_PADDING_CLASS.split(/\s+/),
    ]) {
      expect(inputTokens).toContain(token);
    }
    // No second box: the old `min-h-7 py-1 sm:min-h-6 sm:py-0.5` is gone.
    expect(inputTokens.filter((token) => /^(?:sm:)?(?:py|min-h|max-h)-/.test(token))).toEqual([
      "min-h-9",
      "py-2",
    ]);
    const expectedMaxHeight = resolveChatInputMaxHeightPx({ compactViewport: false, coarsePointer: false });
    expect(expectedMaxHeight).toBe(10 * CHAT_INPUT_LINE_HEIGHT_PX + 2 * 8);
    expect(input?.getAttribute("data-max-height-px")).toBe(String(expectedMaxHeight));
    expect(input?.style.maxHeight).toBe(`${expectedMaxHeight}px`);

    // The leaf div that holds the placeholder text (its ancestors carry the
    // same textContent while the editor is empty).
    const placeholder = Array.from(container.querySelectorAll("div")).find(
      (node) => node.children.length === 0 && node.textContent === "Ask for something...",
    );
    expect(placeholder).toBeDefined();
    for (const token of CHAT_INPUT_OVERLAY_TOP_CLASS.split(/\s+/)) {
      expect(placeholder?.className.split(/\s+/)).toContain(token);
    }
  });

  it("resets the Android caret on keyboard dismissal without moving it or dropping selected text", async () => {
    vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
    await act(async () => {
      root.render(<ChatInput value="Draft" editorState={null} placeholder="Write"
        agentHandles={[]} onChange={vi.fn()} onKeyDown={vi.fn()} />);
    });
    const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
    const text = input.querySelector("[data-lexical-text]")!.firstChild!;
    const selection = window.getSelection()!;
    input.focus();
    selection.collapse(text, 2);
    const reset = vi.spyOn(selection, "collapse");
    window.dispatchEvent(new Event("keyboardDidHide"));
    expect(reset).toHaveBeenCalledWith(text, 2);
    expect(document.activeElement).toBe(input);

    selection.setBaseAndExtent(text, 1, text, 4);
    window.dispatchEvent(new Event("keyboardDidHide"));
    expect(selection.toString()).toBe("raf");
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("expands the same editor without losing its selection or undo history", async () => {
    // Lexical measures the Selection's own Range, which jsdom creates without
    // calling document.createRange. Supply only the missing geometry API.
    const rectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    try {
      const onChange = vi.fn();
      const render = async (expanded: boolean) => act(async () => {
        root.render(<ChatInput value="Draft" editorState={null} placeholder="Write a message"
          agentHandles={[]} onChange={onChange} onKeyDown={vi.fn()} compactViewport expanded={expanded} />);
      });
      await render(false);
      const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]')!;
      const editor = getNearestEditorFromDOMNode(input)!;
      await act(async () => {
        input.focus();
        editor.update(() => $getRoot().selectEnd().insertText(" addition"), { tag: HISTORY_PUSH_TAG });
      });
      expect(input.textContent).toBe("Draft addition");
      const selection = window.getSelection();
      expect(selection?.rangeCount).toBe(1);
      expect(input.contains(selection!.anchorNode)).toBe(true);
      expect(selection?.anchorOffset).toBe("Draft addition".length);
      expect(document.activeElement).toBe(input);
      const anchorNode = selection?.anchorNode;
      const anchorOffset = selection?.anchorOffset;
      await render(true);
      expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
      expect(getNearestEditorFromDOMNode(input)).toBe(editor);
      expect(input.style.maxHeight).toBe("");
      expect(selection?.anchorNode).toBe(anchorNode);
      expect(selection?.anchorOffset).toBe(anchorOffset);
      expect(document.activeElement).toBe(input);
      await render(false);
      expect(container.querySelector('[data-testid="chat-input"]')).toBe(input);
      expect(input.style.maxHeight).not.toBe("");
      expect(selection?.anchorNode).toBe(anchorNode);
      expect(selection?.anchorOffset).toBe(anchorOffset);
      expect(document.activeElement).toBe(input);
      await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
      expect(input.textContent).toBe("Draft");
    } finally {
      if (rectDescriptor) Object.defineProperty(Range.prototype, "getBoundingClientRect", rectDescriptor);
      else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  it("reads the coarse-pointer padding into the cap on touch devices", async () => {
    // On a coarse pointer the controls are 44px, so the editor pads
    // (44 − 20) / 2 = 12px a side (pointer-coarse:py-3 in CSS) and the cap
    // must fold in 24px, not 16px: the JS reads the same media query the
    // Tailwind variant does.
    const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
    const matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: query === COARSE_POINTER_MEDIA_QUERY,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMedia });
    try {
      await act(async () => {
        root.render(
          <ChatInput
            value=""
            editorState={null}
            placeholder="Ask for something..."
            agentHandles={[]}
            onChange={vi.fn()}
            onKeyDown={vi.fn()}
            compactViewport
          />,
        );
      });
      expect(matchMedia).toHaveBeenCalledWith(COARSE_POINTER_MEDIA_QUERY);
      const input = container.querySelector<HTMLElement>('[data-testid="chat-input"]');
      const expectedMaxHeight = resolveChatInputMaxHeightPx({ compactViewport: true, coarsePointer: true });
      expect(expectedMaxHeight).toBe(6 * CHAT_INPUT_LINE_HEIGHT_PX + 2 * 12);
      expect(input?.getAttribute("data-max-height-px")).toBe(String(expectedMaxHeight));
      expect(input?.style.maxHeight).toBe(`${expectedMaxHeight}px`);
    } finally {
      if (originalMatchMedia) {
        Object.defineProperty(window, "matchMedia", originalMatchMedia);
      } else {
        Reflect.deleteProperty(window, "matchMedia");
      }
    }
  });
});
