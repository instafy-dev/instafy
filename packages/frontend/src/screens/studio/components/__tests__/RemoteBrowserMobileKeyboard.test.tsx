// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RemoteBrowserMobileKeyboard } from "../RemoteBrowserMobileKeyboard";

describe("RemoteBrowserMobileKeyboard", () => {
  // The stage the keyboard sits over, and the toolbar slot its trigger goes in.
  let host: HTMLDivElement;
  let slot: HTMLSpanElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    slot = document.createElement("span");
    host = document.createElement("div");
    document.body.append(slot, host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    host.remove();
    slot.remove();
    vi.restoreAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("reserves only its visible measured bar, releases space when closed or disabled, and cleans up", async () => {
    const onMessage = vi.fn();
    const onOccupiedHeightChange = vi.fn();
    let barHeight = 58;
    let parentHeight = 232;
    const rect = (top: number, height: number, width = 390) => ({ top, bottom: top + height, height, width }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this === host ? rect(154, parentHeight) : rect(154 + parentHeight - barHeight - 12, barHeight);
    });
    const render = (enabled = true) => act(async () => root.render(
      <RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled={enabled} onMessage={onMessage} onOccupiedHeightChange={onOccupiedHeightChange} />,
    ));
    const open = async () => act(async () => slot.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-open"]')!.click());
    await render(); expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(0);
    await open(); expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(70);
    const input = host.querySelector<HTMLInputElement>('[data-testid="shared-browser-mobile-keyboard-input"]')!;
    parentHeight = 61;
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(61);
    expect(host.querySelector("input")).toBe(input); expect(document.activeElement).toBe(input);
    barHeight = 0; // Fine-pointer CSS can hide the still-open mobile control.
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(0);
    barHeight = 58; parentHeight = 232;
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(70);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-close"]')!.click());
    expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(0);
    await open(); await render(false);
    expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(0); expect(host.querySelector("input")).toBeNull();
    await render(); await open();
    await act(async () => root.render(null));
    expect(onOccupiedHeightChange).toHaveBeenLastCalledWith(0);
    onOccupiedHeightChange.mockClear();
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(onOccupiedHeightChange).not.toHaveBeenCalled(); expect(onMessage).not.toHaveBeenCalled();
  });

  it("focuses in the opening tap and deduplicates paired control-key events", async () => {
    const onMessage = vi.fn();
    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame");
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });

    const open = slot.querySelector<HTMLButtonElement>(
      '[data-testid="shared-browser-mobile-keyboard-open"]',
    );
    expect(open).not.toBeNull();
    await act(async () => {
      open?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="shared-browser-mobile-keyboard-input"]',
    );
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(input?.getAttribute("autocapitalize")).toBe("none");
    expect(input?.getAttribute("autocorrect")).toBe("off");
    expect(input?.getAttribute("spellcheck")).toBe("false");

    await act(async () => {
      input?.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          data: "Hej",
          inputType: "insertText",
        }),
      );
      input?.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Backspace",
          code: "Backspace",
        }),
      );
      input?.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "deleteContentBackward",
        }),
      );
      input?.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Enter",
          code: "Enter",
        }),
      );
      input?.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertLineBreak",
        }),
      );
    });

    expect(onMessage.mock.calls.map(([message]) => message)).toEqual([
      { type: "text", text: "Hej" },
      expect.objectContaining({
        type: "key",
        kind: "rawKeyDown",
        key: "Backspace",
      }),
      expect.objectContaining({
        type: "key",
        kind: "keyUp",
        key: "Backspace",
      }),
      expect.objectContaining({
        type: "key",
        kind: "keyDown",
        key: "Enter",
        text: "\r",
      }),
      expect.objectContaining({
        type: "key",
        kind: "keyUp",
        key: "Enter",
        text: "",
      }),
    ]);
  });

  it.each(["insertLineBreak", "insertParagraph"])("forwards software %s as one Enter action", async inputType => {
    const onMessage = vi.fn();
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });
    await act(async () => {
      slot.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-open"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const event = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType });
    await act(async () => {
      host.querySelector<HTMLInputElement>('[data-testid="shared-browser-mobile-keyboard-input"]')
        ?.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(onMessage.mock.calls.map(([message]) => message)).toEqual([
      {
        type: "key", kind: "keyDown", key: "Enter", code: "Enter", text: "\r", modifiers: 0,
        autoRepeat: false, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      },
      {
        type: "key", kind: "keyUp", key: "Enter", code: "Enter", text: "", modifiers: 0,
        autoRepeat: false, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      },
    ]);
  });

  it.each<{ label: string; init: KeyboardEventInit; text: string; modifiers: number }>([
    { label: "Shift+Enter", init: { key: "Enter", code: "Enter", shiftKey: true }, text: "\r", modifiers: 8 },
    { label: "NumpadEnter", init: { key: "Enter", code: "NumpadEnter" }, text: "\r", modifiers: 0 },
    { label: "Control+Enter", init: { key: "Enter", code: "Enter", ctrlKey: true }, text: "", modifiers: 2 },
    { label: "Alt+Enter", init: { key: "Enter", code: "Enter", altKey: true }, text: "", modifiers: 1 },
    { label: "Meta+Enter", init: { key: "Enter", code: "Enter", metaKey: true }, text: "", modifiers: 4 },
  ])("preserves $label in a mobile field with a hardware keyboard", async ({ init, text, modifiers }) => {
    const onMessage = vi.fn();
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });
    await act(async () => {
      slot.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-open"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLInputElement>('[data-testid="shared-browser-mobile-keyboard-input"]')
        ?.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
    });

    expect(onMessage.mock.calls.map(([message]) => message)).toEqual([
      expect.objectContaining({ type: "key", kind: text ? "keyDown" : "rawKeyDown", code: init.code, text, modifiers }),
      expect.objectContaining({ type: "key", kind: "keyUp", code: init.code, text: "", modifiers }),
    ]);
  });

  it("forwards rapid printable keys without waiting for beforeinput or inserting locally", async () => {
    const onMessage = vi.fn();
    await act(async () => root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />));
    await act(async () => slot.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-open"]')!.click());
    const input = host.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      for (const key of "iPhone WiFi åäö 123") {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        input.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
    });
    expect(onMessage.mock.calls.map(([message]) => message.text).join("")).toBe("iPhone WiFi åäö 123");
    expect(input.value).toBe("");
    onMessage.mockClear();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, bubbles: true, cancelable: true }));
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true }));
      input.dispatchEvent(new CompositionEvent("compositionend", { data: "に", bubbles: true }));
    });
    expect(onMessage.mock.calls.map(([message]) => message)).toEqual([{ type: "text", text: "に" }]);
  });

  it("waits for IME composition to finish before forwarding text", async () => {
    const onMessage = vi.fn();
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });
    await act(async () => {
      slot
        .querySelector<HTMLButtonElement>(
          '[data-testid="shared-browser-mobile-keyboard-open"]',
        )
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="shared-browser-mobile-keyboard-input"]',
    );

    await act(async () => {
      input?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input?.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          data: "に",
          inputType: "insertCompositionText",
          isComposing: true,
        }),
      );
      input?.dispatchEvent(
        new CompositionEvent("compositionend", {
          bubbles: true,
          data: "日本語",
        }),
      );
      if (input) {
        input.value = "日本語";
        input.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data: "日本語",
            inputType: "insertFromComposition",
          }),
        );
      }
    });

    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith({ type: "text", text: "日本語" });
  });

  async function openKeyboardForComposition() {
    const onMessage = vi.fn();
    await act(async () => root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />));
    await act(async () => slot.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-open"]')!.click());
    const input = host.querySelector<HTMLInputElement>("input")!;
    const commit = (data: string) => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
    };
    return { input, onMessage, commit };
  }

  it.each(["insertText", "insertReplacementText"])("forwards a composition once despite a matching %s", async (inputType) => {
    const { input, onMessage, commit } = await openKeyboardForComposition();
    const data = "日本語";
    const paired = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType, data });
    act(() => {
      commit(data);
      input.dispatchEvent(paired);
    });
    expect(paired.defaultPrevented).toBe(true);
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith({ type: "text", text: data });
    expect(input.value).toBe("");
  });

  it("accepts identical text in the next task even without a paired input event", async () => {
    const { input, onMessage, commit } = await openKeyboardForComposition();
    vi.useFakeTimers();
    act(() => {
      commit("語");
      vi.runOnlyPendingTimers();
      input.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true, cancelable: true, inputType: "insertText", data: "語",
      }));
    });
    expect(onMessage.mock.calls.map(([message]) => message.text)).toEqual(["語", "語"]);
  });

  it("preserves unrelated input immediately after an IME commit", async () => {
    const { input, onMessage, commit } = await openKeyboardForComposition();
    act(() => {
      commit("語");
      input.value = "a";
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "a" }));
    });
    expect(onMessage.mock.calls.map(([message]) => message.text)).toEqual(["語", "a"]);
    expect(input.value).toBe("");
  });

  it("does not suppress later text after a cancelled IME composition", async () => {
    const onMessage = vi.fn();
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });
    await act(async () => {
      slot
        .querySelector<HTMLButtonElement>(
          '[data-testid="shared-browser-mobile-keyboard-open"]',
        )
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="shared-browser-mobile-keyboard-input"]',
    );

    await act(async () => {
      input?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input?.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "" }),
      );
      if (input) {
        input.value = "a";
        input.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data: "a",
            inputType: "insertText",
          }),
        );
      }
    });

    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith({ type: "text", text: "a" });
  });

  it("uses the input event once when beforeinput cannot be cancelled", async () => {
    const onMessage = vi.fn();
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });
    await act(async () => {
      slot
        .querySelector<HTMLButtonElement>(
          '[data-testid="shared-browser-mobile-keyboard-open"]',
        )
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="shared-browser-mobile-keyboard-input"]',
    );

    await act(async () => {
      input?.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: false,
          data: "Hej",
          inputType: "insertText",
        }),
      );
      if (input) {
        input.value = "Hej";
        input.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data: "Hej",
            inputType: "insertText",
          }),
        );
      }
    });

    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith({ type: "text", text: "Hej" });
  });

  it("disappears immediately when remote input authority is revoked", async () => {
    const onMessage = vi.fn();
    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />);
    });
    expect(
      slot.querySelector('[data-testid="shared-browser-mobile-keyboard"]'),
    ).not.toBeNull();

    await act(async () => {
      root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled={false} onMessage={onMessage} />);
    });

    expect(
      document.querySelector('[data-testid="shared-browser-mobile-keyboard"]'),
    ).toBeNull();
  });

  // A local test: a floating "Keyboard" button sat over the page on a phone.
  it("puts its closed trigger in the toolbar's slot as an icon, never over the page", async () => {
    const onMessage = vi.fn();
    await act(async () => root.render(<RemoteBrowserMobileKeyboard triggerPortalTarget={slot} enabled onMessage={onMessage} />));
    const trigger = slot.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-open"]')!;
    expect(trigger.getAttribute("aria-label")).toBe("Open remote keyboard");
    expect(trigger.textContent).toBe("");
    expect(host.querySelector('[data-testid="shared-browser-mobile-keyboard-open"]')).toBeNull();
    expect(host.textContent).toBe("");

    // Its bar opens over the bottom of the page, and the icon leaves the toolbar.
    await act(async () => trigger.click());
    const input = host.querySelector<HTMLInputElement>('[data-testid="shared-browser-mobile-keyboard-input"]')!;
    expect(document.activeElement).toBe(input);
    expect(slot.childElementCount).toBe(0);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="shared-browser-mobile-keyboard-close"]')!.click());
    expect(host.querySelector("input")).toBeNull();
    expect(slot.querySelector('[data-testid="shared-browser-mobile-keyboard-open"]')).not.toBeNull();

    // With no toolbar slot there is no trigger at all.
    await act(async () => root.render(<RemoteBrowserMobileKeyboard enabled onMessage={onMessage} />));
    expect(document.querySelector('[data-testid="shared-browser-mobile-keyboard-open"]')).toBeNull();
  });
});
