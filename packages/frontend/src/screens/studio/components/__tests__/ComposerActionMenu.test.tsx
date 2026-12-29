// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerActionMenu } from "../ComposerActionMenu";
import { registerNativeBackAction } from "../../../../native/nativeBackButtonCoordinator";
import {
  AVAILABLE_FEATURED_CONNECTORS,
  CONNECTORS,
  FEATURED_CONNECTORS,
  isConnectorAvailable,
  type ProductConnector,
} from "../connectors";

const native = vi.hoisted(() => ({ platform: vi.fn(() => "web"), listen: vi.fn() }));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: native.platform } }));
vi.mock("@capacitor/app", () => ({ App: { addListener: native.listen } }));

// The trigger is a pass-through so the popover content always renders. It
// mirrors the menu's controlled open state so a test can observe closeMenu()
// (data-open flips to "false") and open the menu the way a trigger press would.
vi.mock("react-aria-components", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-aria-components")>();
  return {
    ...original,
    DialogTrigger: ({
      children,
      isOpen,
      onOpenChange,
    }: {
      children: ReactNode;
      isOpen?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) => (
      <div data-testid="mock-dialog-trigger" data-open={isOpen ? "true" : "false"}>
        <button type="button" data-testid="mock-dialog-trigger-open" onClick={() => onOpenChange?.(true)} />
        {children}
      </div>
    ),
  };
});

vi.mock("../../../../components/aria/StudioPopover", () => ({
  StudioDialogPopover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

describe("ComposerActionMenu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    native.platform.mockReturnValue("web");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderMenu(
    showNewBrowserAction: boolean,
    showInviteAction = true,
    sendActions: {
      continuousTyping?: ComponentProps<typeof ComposerActionMenu>["continuousTyping"];
      tabAutocomplete?: ComponentProps<typeof ComposerActionMenu>["tabAutocomplete"];
      onQueueMessage?: () => void;
      onStashDraft?: () => void;
      queueDisabled?: boolean;
      stashDisabled?: boolean;
      onExpandDraft?: () => void;
      onUploadImage?: () => void;
      onAddSpaceFile?: () => void;
      onScanPhotos?: () => void;
      onMeasureSpace?: () => void;
      uploadImageDisabled?: boolean;
      uploadImageUnavailableReason?: string | null;
      onInsertSuggestion?: () => void;
      onStartVoiceInput?: () => void;
      voiceInputDisabled?: boolean;
      onToggleVoiceReplies?: () => void;
      voiceRepliesEnabled?: boolean;
      voiceRepliesDisabled?: boolean;
      mutationDisabled?: boolean;
      onOpenNewBrowser?: () => void;
      onSelectConnector?: (connector: ProductConnector) => void;
      onBrowseConnectors?: () => void;
      onConnectAi?: () => void;
      onAddAgent?: () => void;
      installedSkillNames?: ReadonlySet<string>;
    } = {},
  ) {
    await act(async () => {
      root.render(
        <ComposerActionMenu
          pendingNewBrowser={false}
          showNewBrowserAction={showNewBrowserAction}
          showInviteAction={showInviteAction}
          onOpenBrowser={vi.fn()}
          onOpenNewBrowser={vi.fn()}
          onOpenInvite={vi.fn()}
          onImportGithubRepo={vi.fn()}
          onInsertCommand={vi.fn()}
          triggerIconClassName="h-[22px] w-[22px]"
          {...sendActions}
        />,
      );
    });
  }

  it("offers a separate opt-in for Tab autocomplete and explains draft access", async () => {
    const onChange = vi.fn();
    const tabAutocomplete = { enabled: false, onChange };
    await renderMenu(true, true, { tabAutocomplete });
    const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(toggle.checked).toBe(false);
    expect(toggle.getAttribute("aria-label")).toBe("Tab autocomplete");
    const description = document.getElementById(toggle.getAttribute("aria-describedby")!);
    expect(description?.textContent).toContain("Personal AI reads your draft");
    expect(description?.textContent).toContain("Press Tab to accept");
    await act(async () => toggle.click());
    expect(onChange).toHaveBeenCalledWith(true);
    await renderMenu(true, true, { tabAutocomplete, mutationDisabled: true });
    expect(container.querySelector('input[role="switch"]')).toBeNull();
  });

  it("explains automatic sending and credit use before continuous typing is enabled", async () => {
    const onToggle = vi.fn();
    await renderMenu(true, true, { continuousTyping: { enabled: false, onToggle } });
    const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]')!;
    expect(toggle.checked).toBe(false);
    expect(toggle.getAttribute("aria-label")).toBe("Continuous typing");
    const description = document.getElementById(toggle.getAttribute("aria-describedby")!);
    expect(description?.textContent).toContain("Personal AI reads your draft");
    expect(description?.textContent).toContain("sends requests automatically");
    expect(description?.textContent).toContain("credits or quota");
    await act(async () => toggle.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("disables unavailable continuous typing but always permits turning it off", async () => {
    const control = { enabled: false, onToggle: vi.fn(), disabledReason: "Connect personal AI." };
    const toggle = () => container.querySelector<HTMLInputElement>('input[role="switch"]')!;
    await renderMenu(true, true, { continuousTyping: control });
    expect(toggle().disabled).toBe(true);
    expect(container.textContent).toContain(control.disabledReason);
    await renderMenu(true, true, { continuousTyping: { ...control, enabled: true } });
    expect(toggle().checked).toBe(true);
    expect(toggle().disabled).toBe(false);
    await act(async () => toggle().click());
    expect(control.onToggle).toHaveBeenCalledTimes(1);
    await renderMenu(true, true, { continuousTyping: control, mutationDisabled: true });
    expect(toggle()).toBeNull();
  });

  it("omits the folded composer controls unless the composer hands them over", async () => {
    await renderMenu(true);

    expect(container.querySelector('[data-testid="composer-action-menu-upload-image"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-insert-suggestion"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-voice-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-voice-replies"]')).toBeNull();
  });

  it.each([false, true])("keeps ordinary draft actions without a dedicated review action (read-only: %s)", async (mutationDisabled) => {
    // A stale caller forwarding the removed optional action cannot bring the
    // dedicated review surface back into the composer.
    const actions = { onOpenSpaceReview: vi.fn(), onExpandDraft: vi.fn(), mutationDisabled };
    await renderMenu(true, true, actions);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')!.click());

    expect(container.querySelector('[data-testid="composer-action-menu-space-review"]')).toBeNull();
    expect(container.textContent).not.toContain("Space review");
    expect(container.querySelector('[data-testid="composer-action-menu-open-browser"]') !== null).toBe(!mutationDisabled);
    expect(container.querySelector('[data-testid="composer-action-menu-invite"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-expand-draft"]')!.click());
    expect(actions.onExpandDraft).toHaveBeenCalledOnce();
    expect(actions.onOpenSpaceReview).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mock-dialog-trigger"]')?.getAttribute("data-open")).toBe("false");
  });

  it("closes the menu before expanding the draft", async () => {
    const onExpandDraft = vi.fn();
    await renderMenu(true, true, { onExpandDraft });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-expand-draft"]')!.click());
    expect(onExpandDraft).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="mock-dialog-trigger"]')?.getAttribute("data-open")).toBe("false");
  });

  it("handles Android Back through menu levels before the expanded draft", async () => {
    native.platform.mockReturnValue("android");
    let back: (() => void) | undefined;
    native.listen.mockImplementation(async (_event: string, handler: () => void) => {
      back = handler;
      return { remove: async () => {} };
    });
    const collapseDraft = vi.fn();
    const unregister = registerNativeBackAction(collapseDraft, 90);
    try {
      await renderMenu(true);
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')!.click());
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-commands"]')!.click());
      await act(async () => back!());
      expect(container.querySelector('[data-testid="composer-action-menu-commands"]')).not.toBeNull();
      expect(collapseDraft).not.toHaveBeenCalled();
      await act(async () => back!());
      expect(container.querySelector('[data-testid="mock-dialog-trigger"]')?.getAttribute("data-open")).toBe("false");
      expect(collapseDraft).not.toHaveBeenCalled();
      await act(async () => back!());
      expect(collapseDraft).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("offers a space file separately from chat attachments only with write access", async () => {
    const onUploadImage = vi.fn();
    const onAddSpaceFile = vi.fn();
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-add-space-file"]');
    await renderMenu(true, true, { onUploadImage });
    expect(button()).toBeNull();
    await renderMenu(true, true, { onUploadImage, onAddSpaceFile, uploadImageDisabled: true });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')!.click());
    expect(button()?.textContent).toBe("Add file to space");
    await act(async () => button()!.click());
    expect(onAddSpaceFile).toHaveBeenCalledOnce();
    expect(onUploadImage).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mock-dialog-trigger"]')?.getAttribute("data-open")).toBe("false");
    await renderMenu(true, true, { onAddSpaceFile, mutationDisabled: true });
    expect(button()).toBeNull();
  });

  it("offers local scanning separately from attachments only when workspace writes are available", async () => {
    const onScanPhotos = vi.fn();
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-scan-photos"]');
    await renderMenu(true, true, { onScanPhotos, uploadImageDisabled: true });
    expect(onScanPhotos).not.toHaveBeenCalled();
    expect(button()?.textContent).toContain("Scan from photos");
    await act(async () => button()!.click());
    expect(onScanPhotos).toHaveBeenCalledOnce();
    await renderMenu(true, true, { onScanPhotos, mutationDisabled: true });
    expect(button()).toBeNull();
  });

  it("opens the measurement dialog only on request in a writable chat", async () => {
    const onMeasureSpace = vi.fn();
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-measure-space"]');
    await renderMenu(true, true, { onMeasureSpace });
    expect(onMeasureSpace).not.toHaveBeenCalled();
    expect(button()?.textContent).toContain("Measure a space");
    await act(async () => button()!.click());
    expect(onMeasureSpace).toHaveBeenCalledOnce();
    await renderMenu(true, true, { onMeasureSpace, mutationDisabled: true });
    expect(button()).toBeNull();
  });

  it("offers Upload image and Insert suggestion from the composer actions", async () => {
    const onUploadImage = vi.fn();
    const onInsertSuggestion = vi.fn();
    await renderMenu(true, true, { onUploadImage, onInsertSuggestion });

    const upload = container.querySelector('[data-testid="composer-action-menu-upload-image"]') as HTMLButtonElement;
    const suggestion = container.querySelector(
      '[data-testid="composer-action-menu-insert-suggestion"]',
    ) as HTMLButtonElement;
    expect(upload.textContent).toContain("Upload image");
    expect(suggestion.textContent).toContain("Insert suggestion");

    await act(async () => upload.click());
    await act(async () => suggestion.click());
    expect(onUploadImage).toHaveBeenCalledTimes(1);
    expect(onInsertSuggestion).toHaveBeenCalledTimes(1);
  });

  it("keeps image upload gated while unavailable or mutations are disabled", async () => {
    await renderMenu(true, true, { onUploadImage: vi.fn(), uploadImageDisabled: true });
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-upload-image"]')?.disabled,
    ).toBe(true);

    await renderMenu(true, true, { onUploadImage: vi.fn(), mutationDisabled: true });
    expect(container.querySelector('[data-testid="composer-action-menu-upload-image"]')).toBeNull();
  });

  it("turns Upload image off with a short reason when this server can't store attachments", async () => {
    const onUploadImage = vi.fn();
    await renderMenu(true, true, {
      onUploadImage,
      uploadImageUnavailableReason: "This server can't store attachments.",
    });
    const upload = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-upload-image"]');
    expect(upload?.disabled).toBe(true);
    expect(upload?.textContent).toContain("Upload image");
    expect(upload?.textContent).toContain("This server can't store attachments.");
    expect(upload?.parentElement?.getAttribute("title")).toBe("This server can't store attachments.");
    await act(async () => upload?.click());
    expect(onUploadImage).not.toHaveBeenCalled();

    await renderMenu(true, true, { onUploadImage, uploadImageUnavailableReason: null });
    const enabled = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-upload-image"]');
    expect(enabled?.disabled).toBe(false);
    expect(enabled?.textContent).not.toContain("store attachments");
  });

  it("keeps dictation reachable when the composer hands it to the menu", async () => {
    const onStartVoiceInput = vi.fn();
    await renderMenu(true, true, { onStartVoiceInput });

    const dictate = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-voice-input"]')!;
    expect(dictate.textContent).toContain("Dictate message");
    await act(async () => dictate.click());
    expect(onStartVoiceInput).toHaveBeenCalledTimes(1);
  });

  it("keeps button semantics and skips disabled rows during keyboard navigation", async () => {
    const onStartVoiceInput = vi.fn();
    await renderMenu(true, true, {
      onUploadImage: vi.fn(),
      onStartVoiceInput,
      voiceInputDisabled: true,
    });
    const upload = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-upload-image"]')!;
    const dictate = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-voice-input"]')!;
    const importRepo = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-import-github"]')!;
    expect(upload.getAttribute("role")).not.toBe("menuitem");
    expect(dictate.disabled).toBe(true);
    await act(async () => {
      upload.focus();
      upload.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(importRepo);
    await act(async () => {
      importRepo.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
      dictate.click();
    });
    expect(document.activeElement).toBe(upload);
    expect(onStartVoiceInput).not.toHaveBeenCalled();
  });

  it.each([
    { voiceRepliesEnabled: false, label: "Turn on spoken replies" },
    { voiceRepliesEnabled: true, label: "Turn off spoken replies" },
  ])("offers '$label' for spoken replies", async ({ voiceRepliesEnabled, label }) => {
    const onToggleVoiceReplies = vi.fn();
    await renderMenu(true, true, { onToggleVoiceReplies, voiceRepliesEnabled });

    const replies = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-voice-replies"]')!;
    expect(replies.textContent).toContain(label);
    await act(async () => replies.click());
    expect(onToggleVoiceReplies).toHaveBeenCalledTimes(1);
  });

  it("does not invoke unavailable dictation or spoken reply actions", async () => {
    const onStartVoiceInput = vi.fn();
    const onToggleVoiceReplies = vi.fn();
    await renderMenu(true, true, {
      onStartVoiceInput,
      voiceInputDisabled: true,
      onToggleVoiceReplies,
      voiceRepliesDisabled: true,
    });

    const dictate = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-voice-input"]')!;
    const replies = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-voice-replies"]')!;
    expect(dictate.disabled).toBe(true);
    expect(replies.disabled).toBe(true);
    await act(async () => {
      dictate.click();
      replies.click();
    });
    expect(onStartVoiceInput).not.toHaveBeenCalled();
    expect(onToggleVoiceReplies).not.toHaveBeenCalled();
  });

  it("omits dictation and spoken replies while mutations are disabled", async () => {
    await renderMenu(true, true, {
      onStartVoiceInput: vi.fn(),
      onToggleVoiceReplies: vi.fn(),
      mutationDisabled: true,
    });

    expect(container.querySelector('[data-testid="composer-action-menu-voice-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-voice-replies"]')).toBeNull();
  });

  it("explains that the additional-tab action prepares the next AI request", async () => {
    const onOpenNewBrowser = vi.fn();
    await renderMenu(true, true, { onOpenNewBrowser });

    const newTabRequest = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-open-new-browser"]')!;
    expect(newTabRequest.textContent).toContain("Ask AI for a new tab");
    expect(newTabRequest.textContent).toContain("Uses your next message to request another tab.");
    await act(async () => newTabRequest.click());
    expect(onOpenNewBrowser).toHaveBeenCalledTimes(1);
  });

  it("hides the Shared-only additional-page action in Personal mode", async () => {
    await renderMenu(false);

    expect(container.querySelector('[data-testid="composer-action-menu-open-new-browser"]')).toBeNull();
    expect(container.textContent).not.toContain("Ask AI for a new tab");
    expect(container.querySelector('[data-testid="composer-action-menu-open-browser"]')).not.toBeNull();
  });

  it("hides the invite action when the current member cannot share the space", async () => {
    await renderMenu(true, false);

    expect(container.querySelector('[data-testid="composer-action-menu-invite"]')).toBeNull();
    expect(container.textContent).not.toContain("Invite teammates");
  });

  it("lists Connect a tool right after Import GitHub repo and opens the connect view", async () => {
    const onSelectConnector = vi.fn();
    const onBrowseConnectors = vi.fn();
    await renderMenu(true, true, { onSelectConnector, onBrowseConnectors });

    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid^="composer-action-menu-"]'),
    ).map((row) => row.dataset.testid);
    const importIndex = rows.indexOf("composer-action-menu-import-github");
    expect(importIndex).toBeGreaterThanOrEqual(0);
    expect(rows[importIndex + 1]).toBe("composer-action-menu-connect");
    expect(rows[importIndex + 2]).toBe("composer-action-menu-open-browser");

    const menuState = container.querySelector<HTMLDivElement>('[data-testid="mock-dialog-trigger"]')!;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')?.click(),
    );
    expect(menuState.dataset.open).toBe("true");

    const connect = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect"]')!;
    expect(connect.textContent).toContain("Connect a tool");
    // The row opens a further list, so it carries a chevron like Commands.
    expect(connect.querySelectorAll("svg").length).toBe(2);
    await act(async () => connect.click());
    // The row switches views: no handler call, the menu stays open, and the
    // connect view lists a back row plus one row per connector, in order.
    expect(onSelectConnector).not.toHaveBeenCalled();
    expect(menuState.dataset.open).toBe("true");
    expect(container.querySelector('[data-testid="composer-action-menu-import-github"]')).toBeNull();
    const back = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-back"]');
    expect(back?.textContent).toContain("Connect a tool");
    const connectRows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid^="composer-action-menu-connect-"]'),
    ).map((row) => row.dataset.testid);
    // Back, the featured rows that can be selected today in list order, then
    // Browse all tools. Soon rows are not listed (the sheet names them with
    // their Badge), and the paste link lives in the sheet too.
    expect(connectRows).toEqual([
      "composer-action-menu-connect-back",
      ...AVAILABLE_FEATURED_CONNECTORS.map((entry) => `composer-action-menu-connect-${entry.id}`),
      "composer-action-menu-connect-browse",
    ]);
    expect(connectRows).toEqual([
      "composer-action-menu-connect-back",
      "composer-action-menu-connect-notion",
      "composer-action-menu-connect-github",
      "composer-action-menu-connect-freefinance",
      "composer-action-menu-connect-browse",
    ]);
    for (const entry of FEATURED_CONNECTORS) {
      if (!isConnectorAvailable(entry)) {
        expect(container.querySelector(`[data-testid="composer-action-menu-connect-${entry.id}"]`)).toBeNull();
      }
    }
    expect(container.querySelector('[data-testid="composer-action-menu-connect-slack"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-connect-discord"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-connect-other"]')).toBeNull();
    expect(container.textContent).not.toContain("Import custom skill");
    expect(container.textContent).not.toContain("Soon");
    expect(container.textContent).not.toContain("coming soon");
    expect(container.querySelector("button[disabled]")).toBeNull();
    expect(
      container.querySelector('[data-testid="composer-action-menu-connect-browse"]')?.textContent,
    ).toContain("Browse all tools");
    expect(container.textContent).not.toContain("Installed");
    expect(container.textContent).not.toContain("\u2014");

    // The published Notion row is live with no Badge and no hover title.
    const notionRow = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-notion"]')!;
    expect(notionRow.disabled).toBe(false);
    expect(notionRow.textContent).toBe("Notion");
    expect(notionRow.querySelector("span.rounded-full")).toBeNull();
    expect(notionRow.parentElement?.getAttribute("title")).toBeNull();
    const githubRow = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-github"]')!;
    expect(githubRow.disabled).toBe(false);
    expect(githubRow.textContent).toBe("GitHub");
    expect(githubRow.parentElement?.getAttribute("title")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-browse"]')?.disabled).toBe(false);
    expect(container.textContent).not.toContain("please");

    // Arrow keys move between the rows like a menu, wrapping at both ends.
    const pressKey = (element: Element | null | undefined, key: string) =>
      act(async () => {
        element?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });
    await act(async () => back?.focus());
    expect(document.activeElement).toBe(back);
    await pressKey(back, "ArrowDown");
    expect((document.activeElement as HTMLElement | null)?.dataset.testid).toBe(
      "composer-action-menu-connect-notion",
    );
    await pressKey(document.activeElement, "ArrowDown");
    expect((document.activeElement as HTMLElement | null)?.dataset.testid).toBe(
      "composer-action-menu-connect-github",
    );
    await pressKey(document.activeElement, "ArrowUp");
    expect((document.activeElement as HTMLElement | null)?.dataset.testid).toBe(
      "composer-action-menu-connect-notion",
    );
    await pressKey(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(back);
    await pressKey(back, "ArrowUp");
    expect((document.activeElement as HTMLElement | null)?.dataset.testid).toBe(
      "composer-action-menu-connect-browse",
    );
    await pressKey(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(back);
    await pressKey(back, "End");
    expect((document.activeElement as HTMLElement | null)?.dataset.testid).toBe(
      "composer-action-menu-connect-browse",
    );
    await pressKey(document.activeElement, "Home");
    expect(document.activeElement).toBe(back);
    expect(onSelectConnector).not.toHaveBeenCalled();

    // Back returns to the main view without reporting anything.
    await act(async () => back?.click());
    expect(container.querySelector('[data-testid="composer-action-menu-import-github"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-connect-slack"]')).toBeNull();
    expect(onSelectConnector).not.toHaveBeenCalled();
    expect(onBrowseConnectors).not.toHaveBeenCalled();
  });

  it("closes the menu and opens the browse sheet from Browse all tools", async () => {
    const onSelectConnector = vi.fn();
    const onBrowseConnectors = vi.fn();
    await renderMenu(true, true, { onSelectConnector, onBrowseConnectors });

    const menuState = container.querySelector<HTMLDivElement>('[data-testid="mock-dialog-trigger"]')!;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')?.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect"]')?.click(),
    );
    const browse = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-browse"]')!;
    expect(browse.querySelectorAll("svg")).toHaveLength(1);
    await act(async () => browse.click());
    expect(onBrowseConnectors).toHaveBeenCalledTimes(1);
    expect(onSelectConnector).not.toHaveBeenCalled();
    expect(menuState.dataset.open).toBe("false");
    expect(container.querySelector('[data-testid="composer-action-menu-connect-browse"]')).toBeNull();
  });

  it("omits Browse all tools when no browse handler is given", async () => {
    await renderMenu(true, true, { onSelectConnector: vi.fn() });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')?.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect"]')?.click(),
    );
    expect(container.querySelector('[data-testid="composer-action-menu-connect-github"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-connect-browse"]')).toBeNull();
  });

  it("lists no soon row, even with its skill folder installed, and reports the pressed available row", async () => {
    const onSelectConnector = vi.fn();
    await renderMenu(true, true, { onSelectConnector, installedSkillNames: new Set(["notion", "slack"]) });

    const menuState = container.querySelector<HTMLDivElement>('[data-testid="mock-dialog-trigger"]')!;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')?.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect"]')?.click(),
    );

    // An installed folder does not make an unpublished pack selectable: the
    // Slack row is absent rather than badged. Notion's pack is published, so
    // its available skill reads Installed and the row stays live.
    const notion = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-notion"]')!;
    expect(notion.textContent).toContain("Installed");
    expect(notion.disabled).toBe(false);
    expect(container.querySelector('[data-testid="composer-action-menu-connect-slack"]')).toBeNull();
    expect(container.textContent).not.toContain("Soon");
    expect(container.querySelector('[data-testid="composer-action-menu-connect-github"]')?.textContent).not.toContain(
      "Installed",
    );
    expect(onSelectConnector).not.toHaveBeenCalled();
    expect(menuState.dataset.open).toBe("true");

    // The available Notion row reports its connector and closes the menu.
    await act(async () => notion.click());
    expect(onSelectConnector).toHaveBeenCalledTimes(1);
    expect(onSelectConnector.mock.calls[0][0]).toBe(CONNECTORS.find((entry) => entry.id === "notion"));
    expect(menuState.dataset.open).toBe("false");
    expect(container.querySelector('[data-testid="composer-action-menu-import-github"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-connect-notion"]')).toBeNull();

    // Reopen: the GitHub row does the same.
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')?.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect"]')?.click(),
    );
    const github = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-connect-github"]')!;
    await act(async () => github.click());
    expect(onSelectConnector).toHaveBeenCalledTimes(2);
    expect(onSelectConnector.mock.calls[1][0]).toBe(CONNECTORS.find((entry) => entry.id === "github"));
    // closeMenu() flipped the controlled open state to false and reset the view.
    expect(menuState.dataset.open).toBe("false");
    expect(container.querySelector('[data-testid="composer-action-menu-import-github"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-connect-github"]')).toBeNull();
  });

  it("lists Connect an AI after Connect a tool, and closes the menu before opening the dialog", async () => {
    const onConnectAi = vi.fn();
    await renderMenu(true, true, { onSelectConnector: vi.fn(), onConnectAi });

    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid^="composer-action-menu-"]'),
    ).map((row) => row.dataset.testid);
    const connectIndex = rows.indexOf("composer-action-menu-connect");
    expect(connectIndex).toBeGreaterThanOrEqual(0);
    expect(rows[connectIndex + 1]).toBe("composer-action-menu-add-ai");

    const menuState = container.querySelector<HTMLDivElement>('[data-testid="mock-dialog-trigger"]')!;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')?.click(),
    );
    expect(menuState.dataset.open).toBe("true");
    const connectAi = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-add-ai"]')!;
    expect(connectAi.textContent).toContain("Connect an AI");
    await act(async () => connectAi.click());
    expect(onConnectAi).toHaveBeenCalledTimes(1);
    expect(menuState.dataset.open).toBe("false");
  });

  it("closes the menu and opens the agent editor without starting an AI connection", async () => {
    const onAddAgent = vi.fn();
    const onConnectAi = vi.fn();
    await renderMenu(true, true, { onAddAgent, onConnectAi });
    const menuState = container.querySelector<HTMLDivElement>('[data-testid="mock-dialog-trigger"]')!;
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="mock-dialog-trigger-open"]')!.click());
    expect(menuState.dataset.open).toBe("true");
    const addAgent = container.querySelector<HTMLButtonElement>('[data-testid="composer-action-menu-add-agent"]')!;
    expect(addAgent.textContent).toBe("Add agent");
    await act(async () => addAgent.click());
    expect(onAddAgent).toHaveBeenCalledOnce();
    expect(onConnectAi).not.toHaveBeenCalled();
    expect(menuState.dataset.open).toBe("false");
  });

  it("hides Connect an AI and Add agent without handlers or while mutations are disabled", async () => {
    await renderMenu(true);
    expect(container.querySelector('[data-testid="composer-action-menu-add-ai"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-add-agent"]')).toBeNull();

    await renderMenu(true, true, { onConnectAi: vi.fn(), onAddAgent: vi.fn(), mutationDisabled: true });
    expect(container.querySelector('[data-testid="composer-action-menu-add-ai"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-add-agent"]')).toBeNull();
  });

  it("hides Connect a tool without a handler or while mutations are disabled", async () => {
    await renderMenu(true);
    expect(container.querySelector('[data-testid="composer-action-menu-connect"]')).toBeNull();

    await renderMenu(true, true, { onSelectConnector: vi.fn(), mutationDisabled: true });
    expect(container.querySelector('[data-testid="composer-action-menu-connect"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-import-github"]')).toBeNull();
  });

  it("offers accessible one-shot Queue and Stash actions with shortcuts", async () => {
    const onQueueMessage = vi.fn();
    const onStashDraft = vi.fn();
    await renderMenu(true, true, { onQueueMessage, onStashDraft });

    const queue = container.querySelector('[data-testid="composer-action-menu-queue"]') as HTMLButtonElement;
    const stash = container.querySelector('[data-testid="composer-action-menu-stash"]') as HTMLButtonElement;
    expect(queue.textContent).toContain("Queue message");
    expect(stash.textContent).toContain("Stash draft");
    expect(queue.querySelector("kbd")?.getAttribute("aria-label")).toMatch(/plus Enter/);
    expect(stash.querySelector("kbd")?.getAttribute("aria-label")).toMatch(/Shift plus Enter/);
    expect(container.querySelector('[role="separator"]')).not.toBeNull();

    await act(async () => queue.click());
    await act(async () => stash.click());
    expect(onQueueMessage).toHaveBeenCalledTimes(1);
    expect(onStashDraft).toHaveBeenCalledTimes(1);
  });

  it("lists only what can be done now: no disabled Queue or Stash, and no keyboard tip", async () => {
    await renderMenu(true, true, {
      onQueueMessage: vi.fn(), onStashDraft: vi.fn(), queueDisabled: true, stashDisabled: true,
    });
    expect(container.querySelector('[data-testid="composer-action-menu-queue"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-stash"]')).toBeNull();
    expect(container.textContent).not.toContain("Queue message");
    expect(container.textContent).not.toContain("Stash draft");
    // The send button's own label says what Enter does; the menu does not repeat it.
    expect(container.textContent).not.toContain("Enter sends or steers");
    expect(container.querySelector('[data-testid="composer-action-menu-enter-hint"]')).toBeNull();
    // No separator is left behind for the missing pair.
    const separators = container.querySelectorAll('[role="separator"]');
    for (const separator of separators) {
      expect(separator.nextElementSibling?.getAttribute("role")).not.toBe("separator");
    }

    await renderMenu(true, true, {
      onQueueMessage: vi.fn(), onStashDraft: vi.fn(), queueDisabled: false, stashDisabled: true,
    });
    expect(container.querySelector('[data-testid="composer-action-menu-queue"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-action-menu-stash"]')).toBeNull();
  });
});
