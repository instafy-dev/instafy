// @vitest-environment jsdom

import { act, useState } from "react";
import { DialogTrigger } from "react-aria-components";
import { Button } from "../../../../components/Button";
import { StudioDialogModal } from "../../../../components/aria/StudioModal";
import { ChatImageLightboxOverlay } from "../ChatPanelOverlays";
import { ChatTextAttachment } from "../ChatTextAttachment";
import { InlineSecretsForm } from "../InlineSecretsForm";
import * as chatAttachments from "../../../../lib/chatAttachments";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserLocationOptions,
  BrowserTransportSelector,
  PersonalBrowserSurface,
} from "../PersonalBrowserSurface";
import type { usePersonalBrowserBridge } from "../usePersonalBrowserBridge";
import { usePersonalBrowserAiSetup } from "../usePersonalBrowserAiSetup";
import { personalBrowserAiTarget } from "../personalBrowserAi";
import { Status } from "../../../../status/Status";
import { StatusProvider, type StatusContextValue } from "../../../../status/StatusProvider";
import { useStatus } from "../../../../status/useStatus";

type PersonalBrowserModel = ReturnType<typeof usePersonalBrowserBridge>;
type BoundsReply = InstafyDesktopPersonalBrowserStatus & { previewDataUrl?: string };

function deferredBoundsBridge() {
  const requests: Array<{
    bounds: InstafyDesktopPersonalBrowserBounds;
    resolve: (reply: BoundsReply) => void;
  }> = [];
  const setBounds = vi.fn((bounds: InstafyDesktopPersonalBrowserBounds) =>
    new Promise<BoundsReply>((resolve) => requests.push({ bounds, resolve })),
  );
  window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
  return { setBounds, requests, latest: () => requests.at(-1)! };
}

/** Enter in the address field goes, as in every browser; there is no Go button. */
function pressEnter(input: HTMLInputElement) {
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function createModel(): PersonalBrowserModel {
  return {
    approvalModeChoice: "routine",
    preferredApprovalMode: "routine",
    setPreferredApprovalMode: vi.fn(),
    agentError: null,
    agentPhase: "ready",
    available: true,
    checked: true,
    clearDataError: null,
    clearDataState: "idle",
    clearNavigationError: vi.fn(),
    clearData: vi.fn(async () => null),
    close: vi.fn(async () => null),
    closeTab: vi.fn(async () => null),
    confirmSignIn: vi.fn(async () => false),
    goBack: vi.fn(async () => null),
    goForward: vi.fn(async () => null),
    navigate: vi.fn(async () => null),
    navigationError: null,
    ownerId: "owner-1",
    pendingHandoff: null,
    readPage: vi.fn(async () => null),
    reload: vi.fn(async () => null),
    searchChoice: null,
    setSearchEngine: vi.fn(async () => undefined),
    selectTab: vi.fn(async () => null),
    recovering: false,
    retryAgentControl: vi.fn(async () => null),
    retryOpen: vi.fn(),
    runtimeOverride: {
      runtimeId: "desktop-personal-project-1",
      runtimeDisplayName: "Personal Browser on this device",
      preferRuntime: false,
    },
    setAgentControlEnabled: vi.fn(async () => null),
    status: {
      supported: true,
      enabled: true,
      state: "ready",
      visible: true,
      url: "https://example.com/",
      canGoBack: true,
      canGoForward: false,
      agentControlEnabled: true,
      ownerId: "owner-1",
      projectId: "project-1",
      runtimeId: "desktop-personal-project-1",
    },
  };
}

describe("PersonalBrowserSurface", () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalResizeObserver: typeof ResizeObserver | undefined;
  let originalRequestAnimationFrame: typeof requestAnimationFrame;
  let originalCancelAnimationFrame: typeof cancelAnimationFrame;
  let originalGetBoundingClientRect: typeof HTMLElement.prototype.getBoundingClientRect;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    window.localStorage.clear();
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    originalResizeObserver = globalThis.ResizeObserver;
    originalRequestAnimationFrame = window.requestAnimationFrame;
    originalCancelAnimationFrame = window.cancelAnimationFrame;
    originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    globalThis.ResizeObserver = class MockResizeObserver implements ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
    window.requestAnimationFrame = (callback) => {
      callback(0);
      return 1;
    };
    window.cancelAnimationFrame = vi.fn();
    HTMLElement.prototype.getBoundingClientRect = () => ({
      x: 10,
      y: 20,
      left: 10,
      top: 20,
      right: 410,
      bottom: 320,
      width: 400,
      height: 300,
      toJSON: () => ({}),
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    container.remove();
    delete window.instafyDesktop;
    window.localStorage.clear();
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      Reflect.deleteProperty(globalThis, "ResizeObserver");
    }
    window.requestAnimationFrame = originalRequestAnimationFrame;
    window.cancelAnimationFrame = originalCancelAnimationFrame;
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("docks global feedback only for the active native owner without hiding the page", async () => {
    const model = createModel();
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({ ...model.status!, visible: bounds.visible ?? true }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    let status: StatusContextValue;
    const Harness = ({ active }: { active: boolean }) => {
      status = useStatus();
      return <><PersonalBrowserSurface active={active} model={model} /><Status /></>;
    };
    const render = async (active: boolean) => {
      await act(async () => root.render(<StatusProvider><Harness active={active} /></StatusProvider>));
    };
    await render(true);
    await act(async () => status.showStatus("Persistent warning", "warning", 0));
    const toast = document.querySelector('[data-testid="status-toast"]')!;
    expect(toast.closest('[data-testid="status-dock"]')).not.toBeNull();
    expect(setBounds.mock.calls.every(([bounds]) => !bounds.occluded)).toBe(true);
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(setBounds.mock.calls.at(-1)?.[0].occluded).toBe(true);
    expect(toast.closest('[data-testid="status-dock"]')).not.toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(setBounds.mock.calls.at(-1)?.[0].occluded).toBe(false);

    await render(false);
    expect(toast.closest('[data-testid="status-dock"]')).toBeNull();
    await render(true);
    expect(toast.closest('[data-testid="status-dock"]')).not.toBeNull();
    model.status = { ...model.status!, ownerId: "another-owner" };
    await render(true);
    expect(toast.closest('[data-testid="status-dock"]')).toBeNull();
  });

  it("opens tools above the native page without changing its bounds or authority", async () => {
    const model = createModel();
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({...model.status!, ...(bounds.occluded ? {previewDataUrl:"data:image/jpeg;base64,AQID"} : {})}));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const original = setBounds.mock.calls.at(-1);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(setBounds).toHaveBeenLastCalledWith({ x:10, y:20, width:400, height:300, ownerId:"owner-1", visible:true, occluded:true, agentWorking:false });
    expect(document.querySelector('[role="dialog"][aria-label="Browser settings"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')?.getAttribute("src")).toBe("data:image/jpeg;base64,AQID");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(setBounds.mock.calls.at(-1)).toEqual(original);
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    expect(model.close).not.toHaveBeenCalled();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
  });

  it.each(["image", "text"] as const)("occludes the native page for a sibling %s attachment dialog and restores it on close", async kind => {
    const model = createModel();
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({
      ...model.status!, ...(bounds.occluded ? { previewDataUrl: "data:image/jpeg;base64,AQID" } : {}),
    }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    vi.spyOn(chatAttachments, "downloadChatAttachment").mockResolvedValue({ ok: false, reason: "refused" });
    function Harness() {
      const [imageOpen, setImageOpen] = useState(false);
      return <>
        <PersonalBrowserSurface active model={model} />
        <Button onPress={() => setImageOpen(true)}>Open chat image</Button>
        <ChatImageLightboxOverlay imageLightbox={imageOpen ? { src: "/preview.png", alt: "Reference" } : null}
          onClose={() => setImageOpen(false)} />
        <ChatTextAttachment storagePath="11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.txt" fileName="notes.txt" />
      </>;
    }
    await act(async () => root.render(<Harness />));
    const original = setBounds.mock.calls.at(-1)![0];
    const open = kind === "image"
      ? [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Open chat image")!
      : container.querySelector<HTMLButtonElement>('[aria-label="Open notes.txt"]')!;
    await act(async () => open.click());
    expect(setBounds).toHaveBeenLastCalledWith({ ...original, occluded: true });
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).not.toBeNull();
    const close = document.querySelector<HTMLButtonElement>(`[aria-label="${kind === "image" ? "Close image preview" : "Close attachment"}"]`)!;
    await act(async () => close.click());
    expect(setBounds).toHaveBeenLastCalledWith(original);
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    expect(model.close).not.toHaveBeenCalled();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
  });

  it("registers an uncontrolled shared dialog only while its portal is mounted", async () => {
    const model = createModel();
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({ ...model.status!, visible: bounds.visible ?? true }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    await act(async () => root.render(<>
      <PersonalBrowserSurface active model={model} />
      <DialogTrigger>
        <Button>Open account</Button>
        <StudioDialogModal dialogAriaLabel="Account"><Button slot="close">Close account</Button></StudioDialogModal>
      </DialogTrigger>
    </>));
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ occluded: false });
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Open account")!.click());
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ occluded: true });
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"][aria-label="Account"] button')!.click());
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ occluded: false });
  });

  it("keeps fullscreen native content live until every covering modal closes", async () => {
    const model = createModel();
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({ ...model.status!, visible: bounds.visible ?? true }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    const render = async (outer: boolean, inner: boolean) => {
      await act(async () => root.render(<>
        <PersonalBrowserSurface active model={model} />
        <StudioDialogModal isOpen={outer} dialogAriaLabel="Outer modal">
          Outer
          <StudioDialogModal isOpen={inner} dialogAriaLabel="Inner modal">Inner</StudioDialogModal>
        </StudioDialogModal>
      </>));
    };
    await render(false, false);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="personal-browser-fullscreen-toggle"]')!.click());
    expect(document.querySelector('[data-testid="personal-browser-expanded"]')).not.toBeNull();
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ visible: true, occluded: false });
    await render(true, true);
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ visible: true, occluded: true });
    const callsBeforeInnerClose = setBounds.mock.calls.length;
    await render(true, false);
    expect(setBounds.mock.calls.slice(callsBeforeInnerClose).every(([bounds]) => bounds.occluded)).toBe(true);
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ visible: true, occluded: true });
    await render(false, false);
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ visible: true, occluded: false });
    expect(document.querySelector('[data-testid="personal-browser-expanded"]')).not.toBeNull();
    expect(model.close).not.toHaveBeenCalled();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
  });

  it("hands visibility over immediately, preserving hidden bounds and avoiding a hide during return or fullscreen", async () => {
    const model = createModel();
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => {
      void bounds;
      return model.status!;
    });
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    // A real animation frame runs later. Visibility must not wait for it.
    window.requestAnimationFrame = vi.fn(() => 1);
    const visibleRect = HTMLElement.prototype.getBoundingClientRect();
    let hidden = false;
    HTMLElement.prototype.getBoundingClientRect = () => hidden
      ? { ...visibleRect, x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
      : visibleRect;
    const render = (active: boolean) => root.render(<PersonalBrowserSurface active={active} model={model} />);

    await act(async () => render(true));
    expect(setBounds).toHaveBeenCalledWith(expect.objectContaining({ visible: true, width: 400, height: 300 }));
    setBounds.mockClear();
    hidden = true;
    await act(async () => render(false));
    expect(setBounds).toHaveBeenCalledWith(expect.objectContaining({ visible: false, x: 10, y: 20, width: 400, height: 300 }));

    hidden = false;
    setBounds.mockClear();
    await act(async () => render(true));
    expect(setBounds).toHaveBeenCalled();
    expect(setBounds.mock.calls.every(([bounds]) => bounds.visible === true)).toBe(true);
    for (const expanded of [true, false]) {
      setBounds.mockClear();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-fullscreen-toggle"]')!.click());
      expect(Boolean(document.querySelector('[data-testid="personal-browser-expanded"]'))).toBe(expanded);
      expect(setBounds).toHaveBeenCalled();
      expect(setBounds.mock.calls.every(([bounds]) => bounds.visible === true)).toBe(true);
    }
    expect(model.close).not.toHaveBeenCalled();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
  });

  it("reveals a newly laid out viewport without waiting for another animation frame", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    window.requestAnimationFrame = vi.fn(() => 1);
    const rect = HTMLElement.prototype.getBoundingClientRect();
    let hidden = true;
    let resized!: () => void;
    globalThis.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(node: Element) {
        if (node.getAttribute("data-testid") === "personal-browser-viewport") resized = () => this.callback([], this);
      }
      unobserve() {}
      disconnect() {}
    };
    HTMLElement.prototype.getBoundingClientRect = () => hidden ? { ...rect, bottom: rect.top, height: 0 } : rect;
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    expect(bridge.latest().bounds.visible).toBe(false);
    hidden = false;
    await act(async () => resized());
    expect(bridge.latest().bounds).toMatchObject({ visible: true, width: 400, height: 300 });
  });

  it("updates native bounds when Take over removes the reading row before the next animation frame", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    window.requestAnimationFrame = vi.fn(() => 1);
    const rect = HTMLElement.prototype.getBoundingClientRect();
    HTMLElement.prototype.getBoundingClientRect = () => document.querySelector('[data-testid="browser-reading-row"]')
      ? { ...rect, top: 60, y: 60, height: 260 }
      : rect;
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    expect(bridge.latest().bounds).toMatchObject({ visible: true, occluded: false, y: 60, height: 260 });

    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    expect(bridge.latest().bounds).toMatchObject({ visible: true, occluded: false, y: 20, height: 300 });
  });

  it("retains the menu preview until deferred native restoration completes", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(bridge.latest().bounds.occluded).toBe(true);
    await act(async () => bridge.latest().resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,AQID" }));
    const preview = document.querySelector('[data-testid="personal-browser-overlay-preview"]')!;
    expect(preview.getAttribute("src")).toBe("data:image/jpeg;base64,AQID");

    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(document.querySelector('[role="dialog"][aria-label="Browser settings"]')).toBeNull();
    expect(bridge.latest().bounds).toMatchObject({ visible: true, occluded: false });
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBe(preview);
    await act(async () => bridge.latest().resolve(model.status!));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
  });

  it("accepts the sole native preview after later geometry reports in the same open menu", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const openingCapture = bridge.latest();
    expect(openingCapture.bounds.occluded).toBe(true);

    // Desktop captures only false -> true occlusion. Resize and agent status
    // reports while already occluded return status without another image.
    await act(async () => window.dispatchEvent(new Event("resize")));
    const resize = bridge.latest();
    expect(resize).not.toBe(openingCapture);
    expect(resize.bounds.occluded).toBe(true);
    await act(async () => resize.resolve(model.status!));
    await act(async () => root.render(<PersonalBrowserSurface active agentWorking model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => openingCapture.resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,AQID" }));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')?.getAttribute("src")).toBe("data:image/jpeg;base64,AQID");
  });

  it("rejects an old opening capture after the menu closes and reopens before either capture completes", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    const toggle = () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click();
    await act(async () => toggle());
    const oldCapture = bridge.latest();
    await act(async () => toggle());
    const oldRestore = bridge.latest();
    await act(async () => toggle());
    const currentCapture = bridge.latest();

    await act(async () => oldCapture.resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,AQID" }));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    await act(async () => currentCapture.resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,BAUG" }));
    await act(async () => oldRestore.resolve(model.status!));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')?.getAttribute("src")).toBe("data:image/jpeg;base64,BAUG");
  });

  it("retains a matching preview across hiding and returning to Personal while native restoration is pending", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    const render = (active: boolean) => root.render(<PersonalBrowserSurface active={active} model={model} />);
    await act(async () => render(true));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    await act(async () => bridge.latest().resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,AQID" }));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const previousRestore = bridge.latest();
    await act(async () => render(false));
    const hide = bridge.latest();
    expect(hide.bounds.visible).toBe(false);
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    await act(async () => render(true));
    const restore = bridge.latest();
    expect(restore.bounds).toMatchObject({ visible: true, occluded: false });
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')?.getAttribute("src")).toBe("data:image/jpeg;base64,AQID");
    await act(async () => {
      previousRestore.resolve(model.status!);
      hide.resolve({ ...model.status!, visible: false });
    });
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).not.toBeNull();
    await act(async () => restore.resolve(model.status!));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
  });

  it("ignores late capture and restoration replies after a newer menu snapshot arrives", async () => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const oldCapture = bridge.latest();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const oldRestore = bridge.latest();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    await act(async () => bridge.latest().resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,BAUG" }));
    await act(async () => oldCapture.resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,AQID" }));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')?.getAttribute("src")).toBe("data:image/jpeg;base64,BAUG");
    await act(async () => oldRestore.resolve(model.status!));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')?.getAttribute("src")).toBe("data:image/jpeg;base64,BAUG");
  });

  it("rejects a native snapshot from a different tab before frontend status catches up", async () => {
    const model = createModel();
    model.status = { ...model.status!, activeTabId: "tab-1" };
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(bridge.latest().bounds.occluded).toBe(true);

    // Native tab selection can precede its status event reaching the renderer.
    await act(async () => bridge.latest().resolve({
      ...model.status!, activeTabId: "tab-2", previewDataUrl: "data:image/jpeg;base64,AQID",
    }));
    expect(model.status.activeTabId).toBe("tab-1");
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
  });

  it.each(["owner", "tab", "url"] as const)("clears retained previews and ignores old captures when the %s changes", async (change) => {
    const model = createModel();
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => bridge.latest().resolve(model.status!));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    await act(async () => bridge.latest().resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,AQID" }));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new Event("resize")));
    const oldCapture = bridge.latest();
    const next = {
      ...model,
      ownerId: change === "owner" ? "owner-2" : model.ownerId,
      status: {
        ...model.status!,
        ...(change === "owner" ? { ownerId: "owner-2" } : {}),
        ...(change === "tab" ? { activeTabId: "tab-2" } : {}),
        ...(change === "url" ? { url: "https://another.example/" } : {}),
      },
    };
    await act(async () => root.render(<PersonalBrowserSurface active model={next} />));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    await act(async () => oldCapture.resolve({ ...model.status!, previewDataUrl: "data:image/jpeg;base64,BAUG" }));
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
  });

  it("lists the pages the agent reads whenever it holds the browser and takes over every tab in one press", async () => {
    const model = createModel();
    model.status = { ...model.status!, title: "Example Domain", humanControlReady: false };
    model.setAgentControlEnabled = vi.fn(async (enabled: boolean) => ({ ...model.status!, agentControlEnabled: enabled, humanControlReady: !enabled }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: vi.fn(async () => model.status!) };

    // No turn of this conversation is working, yet the agent holds the
    // browser (another conversation's turn, or resumed between turns): the
    // row and its Take over are there all the same.
    const onPauseAgentControl = vi.fn();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} onPauseAgentControl={onPauseAgentControl} />));
    const row = document.querySelector('[data-testid="browser-reading-row"]')!;
    expect([...row.querySelectorAll('[data-testid="browser-reading-page"]')].map((item) => item.textContent))
      .toEqual(["example.com· Example Domain"]);
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-reading-takeover"]')!.click());
    // The same revocation as the toolbar's Take over and Pause: one broker for every tab.
    expect(model.setAgentControlEnabled).toHaveBeenCalledTimes(1);
    expect(model.setAgentControlEnabled).toHaveBeenCalledWith(false);
    // Like the toolbar's Pause, Octo does not reopen the browser by itself afterwards.
    expect(onPauseAgentControl).toHaveBeenCalledTimes(1);

    // The same row while a turn of this conversation works.
    await act(async () => root.render(<PersonalBrowserSurface active agentWorking model={{ ...model }} />));
    expect(document.querySelectorAll('[data-testid="browser-reading-row"]')).toHaveLength(1);

    // Once control is off, the row is gone, also while a turn works.
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true };
    await act(async () => root.render(<PersonalBrowserSurface active agentWorking model={{ ...model }} />));
    expect(document.querySelector('[data-testid="browser-reading-row"]')).toBeNull();
  });

  it("reads a multi-tab host's agent tabs, and never another owner's status", async () => {
    const model = createModel();
    model.status = {
      ...model.status!,
      humanControlReady: false,
      tabs: [
        { id: "t1", url: "https://mine.example/", title: "Mine", active: false },
        { id: "t2", url: "https://www.opened.example/a", title: "Opened", active: false, openedBy: "agent" },
        { id: "t3", url: "https://current.example/", title: "Current", active: true },
      ],
    };
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: vi.fn(async () => model.status!) };
    await act(async () => root.render(<PersonalBrowserSurface active agentWorking model={model} />));
    expect([...document.querySelectorAll('[data-testid="browser-reading-page"]')].map((item) => item.textContent))
      .toEqual(["opened.example· Opened", "current.example· Current"]);

    const foreign = { ...model, status: { ...model.status!, ownerId: "another-owner" } };
    await act(async () => root.render(<PersonalBrowserSurface active agentWorking model={foreign} />));
    expect(document.querySelector('[data-testid="browser-reading-row"]')).toBeNull();
  });

  it("shows Octo's tabs, marked as Octo's, and switches or closes them only once Octo is paused", async () => {
    const model = createModel();
    model.status = {
      ...model.status!,
      tabs: [
        { id: "tab-1", openedBy: "person", active: false, url: "https://example.com/", title: "My page" },
        { id: "tab-2", openedBy: "agent", active: true, url: "https://docs.example.com/guide", title: "Guide" },
      ],
      activeTabId: "tab-2",
      maxAgentTabs: 3,
    };
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: vi.fn(async () => model.status!) };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const tabs = [...document.querySelectorAll<HTMLElement>('[data-testid="personal-browser-tab"]')];
    expect(tabs.map((tab) => [tab.dataset.openedBy, tab.dataset.active])).toEqual([["person", "false"], ["agent", "true"]]);
    expect(tabs[1]!.textContent).toContain("Octo");
    expect(tabs[0]!.textContent).not.toContain("Octo");
    expect(document.querySelector('[aria-label="Close My page"]')).toBeNull();

    // While Octo has control, the person's tab cannot be shown and nothing closes.
    const personTab = document.querySelector<HTMLButtonElement>('[aria-label="My page"]')!;
    expect(personTab.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Close Guide"]')!.disabled).toBe(true);

    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true };
    await act(async () => root.render(<PersonalBrowserSurface active model={{ ...model }} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="My page"]')!.click());
    expect(model.selectTab).toHaveBeenCalledWith("tab-1");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close Guide"]')!.click());
    expect(model.closeTab).toHaveBeenCalledWith("tab-2");
  });

  it("shows no tab row while only the person's tab is open", async () => {
    const model = createModel();
    model.status = { ...model.status!, tabs: [{ id: "tab-1", openedBy: "person", active: true, url: "https://example.com/" }], activeTabId: "tab-1" };
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: vi.fn(async () => model.status!) };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    expect(document.querySelector('[data-testid="personal-browser-tabs"]')).toBeNull();
  });

  it("sends the page only on a press and leaves agent control alone", async () => {
    const model = createModel();
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: vi.fn(async () => model.status!) };
    const onSendPage = vi.fn();
    await act(async () => root.render(<PersonalBrowserSurface active model={model} onSendPage={onSendPage} />));
    const button = document.querySelector<HTMLButtonElement>('[data-testid="browser-send-page"]')!;
    expect(button.getAttribute("aria-label")).toBe("Send page to Octo");
    expect(onSendPage).not.toHaveBeenCalled();
    expect(model.readPage).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(onSendPage).toHaveBeenCalledTimes(1);
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();

    // A tab with no web page has nothing to send; without the callback there is no button.
    const blank = createModel();
    blank.status = { ...blank.status!, url: "about:blank" };
    await act(async () => root.render(<PersonalBrowserSurface active model={blank} onSendPage={onSendPage} />));
    expect(document.querySelector<HTMLButtonElement>('[data-testid="browser-send-page"]')!.disabled).toBe(true);
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    expect(document.querySelector('[data-testid="browser-send-page"]')).toBeNull();
  });

  it("reports valid viewport bounds and explicitly hides the native view", async () => {
    const setBounds = vi.fn(
      async (bounds: InstafyDesktopPersonalBrowserBounds) => {
        void bounds;
        return createModel().status!;
      },
    );
    window.instafyDesktop = {
      notify: vi.fn(async () => undefined),
      personalBrowserSetBounds: setBounds,
    };
    const model = createModel();
    const onModeChange = vi.fn();
    const locationOptions = (
      <BrowserLocationOptions
        checked
        mode="personal"
        onModeChange={onModeChange}
        personalAvailable
      />
    );

    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={locationOptions}
          sharingControls={<div data-testid="sharing-controls">Share this tab</div>}
        />,
      );
    });
    expect(setBounds).toHaveBeenCalledWith({
      x: 10,
      y: 20,
      width: 400,
      height: 300,
      visible: true,
      occluded: false, agentWorking: false,
      ownerId: "owner-1",
    });
    // Where the browser runs is a setting: it is in Options, not the toolbar.
    expect(document.querySelector('[data-testid="browser-location-menu"]')).toBeNull();
    expect(document.querySelector('[data-testid="browser-transport-personal"]')).toBeNull();
    expect(container.textContent).toContain("Ready");
    const chrome = document.querySelector('[data-testid="personal-browser-chrome"]')!;
    const sharing = document.querySelector('[data-testid="sharing-controls"]')!;
    const viewport = document.querySelector('[data-testid="personal-browser-viewport"]')!;
    expect(chrome.compareDocumentPosition(sharing) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(chrome.contains(sharing)).toBe(true);
    // The agent holds control here, so its Reading row sits between the toolbar and the page.
    const readingRow = document.querySelector('[data-testid="browser-reading-row"]');
    expect(readingRow).not.toBeNull();
    expect(chrome.parentElement?.nextElementSibling).toBe(readingRow);
    expect(readingRow?.nextElementSibling).toBe(viewport.parentElement);
    expect(viewport.previousElementSibling?.getAttribute("data-testid")).toBe("status-dock");
    expect(
      container
        .querySelector('[data-testid="personal-browser-agent-status"]')
        ?.getAttribute("aria-label"),
    ).toContain("Personal Browser and agent control are ready");

    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active={false}
          model={model}
          locationOptions={locationOptions}
        />,
      );
    });
    const hiddenBounds = setBounds.mock.calls.at(-1)?.[0];
    expect(hiddenBounds?.visible).toBe(false);
    expect(hiddenBounds?.width).toBeGreaterThanOrEqual(1);
    expect(hiddenBounds?.height).toBeGreaterThanOrEqual(1);
  });

  it("offers where the browser runs in its Options menu and closes that menu when it switches away", async () => {
    const model = createModel();
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: vi.fn(async () => model.status!) };
    const onModeChange = vi.fn();
    const surface = (active: boolean) => (
      <PersonalBrowserSurface
        active={active}
        model={model}
        locationOptions={<BrowserLocationOptions checked mode="personal" onModeChange={onModeChange} personalAvailable />}
      />
    );
    await act(async () => root.render(surface(true)));
    expect(document.querySelector('[data-testid="browser-location-menu"]')).toBeNull();
    expect(document.querySelector('[data-testid="browser-transport-shared"]')).toBeNull();

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Browser settings"]')!.click());
    const settings = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Browser settings"]')!;
    expect(settings.querySelector('[role="group"][aria-label="Browser location"]')).not.toBeNull();
    expect(settings.textContent).toContain("Run browser on");
    expect(settings.querySelector('[data-testid="browser-transport-personal"]')?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => settings.querySelector<HTMLButtonElement>('[data-testid="browser-transport-shared"]')!.click());
    expect(onModeChange).toHaveBeenCalledExactlyOnceWith("shared");

    // The workspace browser takes over: this surface hides, and its menu with it.
    await act(async () => root.render(surface(false)));
    expect(document.querySelector('[role="dialog"][aria-label="Browser settings"]')).toBeNull();
  });

  it("asks for personal AI before Resume, then requires explicit assignment and an independent Resume", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false };
    const onConnect = vi.fn();
    const onAssign = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const onRetry = vi.fn();
    const credential = {
      id: "local", kind: "codex_auth_json" as const, label: "Codex on this computer", metadata: {},
      revokedAt: null, isDefault: false, lastUsedAt: null, createdAt: "", updatedAt: "",
    };
    function Setup({ saved, pinned, error }: { saved?: boolean; pinned?: boolean; error?: boolean }) {
      const target = personalBrowserAiTarget(["octo"], new Map([["octo", {
        id: "octo-id", handle: "octo", displayName: "Octo", provider: "assistant", credentialId: pinned ? "local" : null,
      }]]), { hasDefaultCredential: false, managedAi: { enabled: true } });
      const { aiSetup, aiDialog } = usePersonalBrowserAiSetup({
        target, credentials: saved ? [credential] : [], inventory: error ? "error" : saved ? "needs_default" : "missing",
        onConnect, onAssign, onRetry,
      });
      return <><PersonalBrowserSurface active model={model} aiSetup={aiSetup} />{aiDialog}</>;
    }
    const setup = () => container.querySelector<HTMLButtonElement>('[data-testid="personal-browser-ai-setup"] button');
    const press = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(el => el.textContent === label);
      expect(button).toBeDefined();
      await act(async () => button!.click());
    };
    await act(async () => root.render(<Setup error />));
    await press("Retry");
    expect(onRetry).toHaveBeenCalledOnce();
    await act(async () => root.render(<Setup />));
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Resume agent control"]')).toBeNull();
    expect(container.textContent).toContain("Octo needs a personal AI connection");
    expect(container.querySelector<HTMLInputElement>('[aria-label="Address"]')?.disabled).toBe(false);
    await press("Connect your AI");
    expect(onConnect).toHaveBeenCalledOnce();
    await act(async () => root.render(<Setup saved />));
    await press("Choose AI");
    expect(document.body.textContent).toContain("Your default AI stays the same");
    await press("Cancel");
    expect(onAssign).not.toHaveBeenCalled();
    await press("Choose AI");
    await press("Use for Octo");
    expect(document.body.textContent).toContain("Couldn’t update Octo");
    await press("Use for Octo");
    expect(onAssign).toHaveBeenLastCalledWith("octo-id", "local");
    await act(async () => root.render(<Setup saved pinned />));
    expect(setup()).toBeNull();
    expect(container.querySelector('[aria-label="Resume agent control"]')).not.toBeNull();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
  });

  it("never promises Ready for an unconnected agent on a running device and keeps Stop available", async () => {
    const model = createModel();
    const change = vi.fn(async () => model.status!);
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetMacComputerUse: change };
    model.status = { ...model.status!, macComputerUse: "off" };
    const setup = { message: "Connect an AI for Octo.", action: { actionLabel: "Connect your AI", onAction: vi.fn() } };
    const render = (connected = false) => root.render(<PersonalBrowserSurface active model={model} aiSetup={connected ? null : setup} />);
    await act(async () => render());
    expect(container.textContent).not.toContain("Ready");
    expect(container.textContent).not.toContain("is reading");
    expect(container.textContent).toContain("Waiting for you");
    expect(container.querySelector('[aria-label="Pause agent control"]')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-mac-use"]')?.disabled).toBe(true);
    expect(change).not.toHaveBeenCalled();
    model.status.macComputerUse = "active";
    await act(async () => render());
    expect(container.textContent).not.toContain("Send your task");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="personal-browser-mac-stop"]')!.click());
    expect(change).toHaveBeenCalledExactlyOnceWith({ ownerId: model.ownerId, enabled: false });
    await act(async () => render(true));
    expect(container.querySelector('[data-testid="personal-browser-agent-status"]')?.textContent).toBe("Ready");
  });

  it("lets only the current owner choose a Mac window and stop access outside settings", async () => {
    const model = createModel();
    const change = vi.fn(async () => model.status!);
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({ ...model.status!, visible: bounds.visible ?? true }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetMacComputerUse: change, personalBrowserSetBounds: setBounds };
    const render = (agentWorking = false) => root.render(<PersonalBrowserSurface active agentWorking={agentWorking} model={model} />);
    const start = () => document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-mac-use"]');
    const stop = () => document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-mac-stop"]');
    const open = () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click();

    await act(async () => render());
    await act(async () => open());
    expect(start()).toBeNull();
    model.status = { ...model.status!, macComputerUse: "off", ownerId: "another-owner" };
    await act(async () => render());
    expect(start()).toBeNull();
    model.status.ownerId = model.ownerId!;
    await act(async () => render());
    expect(change).not.toHaveBeenCalled();
    await act(async () => start()!.click());
    expect(change).toHaveBeenCalledExactlyOnceWith({ ownerId: model.ownerId, enabled: true });
    expect(document.querySelector('[role="dialog"][aria-label="Browser settings"]')).toBeNull();
    expect(stop()).toBeNull();

    model.status.macComputerUse = "choosing";
    await act(async () => render());
    expect(container.textContent).toContain("Finish setup and review the window in Instafy.");
    expect(stop()?.disabled).toBe(false);
    model.status.macComputerUse = "active";
    await act(async () => render(true));
    // Hiding the native pane revokes Mac access. Opening settings and
    // starting a task must keep it visible even while the menu covers it.
    expect(setBounds.mock.calls.every(([bounds]) => bounds.visible)).toBe(true);
    expect(setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ agentWorking: true, occluded: false });
    expect(container.textContent).toContain("Send your task to this browser");
    await act(async () => stop()!.click());
    expect(change).toHaveBeenLastCalledWith({ ownerId: model.ownerId, enabled: false });
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    model.status.macComputerUse = "off";
    await act(async () => render());
    expect(stop()).toBeNull();
  });

  it("keeps Mac control unavailable while paused or sharing and hides it on older Desktops", async () => {
    const model = createModel();
    model.status = { ...model.status!, macComputerUse: "off", agentControlEnabled: false };
    const change = vi.fn(async () => model.status!);
    window.instafyDesktop = { notify: vi.fn() };
    const render = () => root.render(<PersonalBrowserSurface active model={model} />);
    const start = () => document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-mac-use"]');
    await act(async () => render());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(start()).toBeNull();
    window.instafyDesktop.personalBrowserSetMacComputerUse = change;
    await act(async () => render());
    expect(start()?.disabled).toBe(true);
    expect(start()?.textContent).toContain("Resume agent control");
    model.status = { ...model.status, agentControlEnabled: true, sharing: true };
    await act(async () => render());
    expect(start()?.disabled).toBe(true);
    expect(start()?.textContent).toContain("Stop sharing");
    await act(async () => start()!.click());
    expect(change).not.toHaveBeenCalled();
  });

  it("keeps Personal disabled when the desktop bridge is unavailable", async () => {
    const onModeChange = vi.fn();
    await act(async () => {
      root.render(
        <BrowserTransportSelector
          checked
          mode="shared"
          onModeChange={onModeChange}
          personalAvailable={false}
        />,
      );
    });
    // The space's browser is named as everywhere else: this space, and the people in it.
    expect(document.querySelector('[data-testid="browser-location-menu"]')?.getAttribute("aria-label")).toBe("Browser location: This space");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-location-menu"]')!.click());
    expect(document.querySelector('[data-testid="browser-location-options"]')?.textContent).not.toMatch(/Workspace|Project members|Shared Browser/);
    const personal = document.querySelector<HTMLButtonElement>(
      '[data-testid="browser-transport-personal"]',
    );
    const shared = document.querySelector<HTMLButtonElement>(
      '[data-testid="browser-transport-shared"]',
    );
    expect(personal?.disabled).toBe(true);
    expect(personal?.getAttribute("aria-label")).toBe("This device");
    expect(shared?.getAttribute("aria-label")).toBe("This space");
    expect(
      document.getElementById(personal?.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toContain("stay on this device");
    expect(
      document.getElementById(shared?.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toContain("People in this space see the same remote browser");
    await act(async () => shared?.click());
    expect(onModeChange).toHaveBeenCalledWith("shared");
    expect(document.querySelector('[role="dialog"][aria-label="Browser location"]')).toBeNull();
  });

  it("expands compact Personal browsing without closing or pausing its native page", async () => {
    const model = createModel();
    await act(async () => root.render(
      <PersonalBrowserSurface active compactChrome model={model} />,
    ));
    expect(container.querySelector('[aria-label="Back"]')).toBeNull();
    expect(container.querySelector('[aria-label="Forward"]')).toBeNull();
    expect(container.querySelector('[aria-label="Reload"]')).not.toBeNull();
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-fullscreen-toggle"]');
    expect(toggle?.getAttribute("aria-label")).toBe("Expand browser");
    await act(async () => toggle?.click());
    expect(document.querySelector('[data-testid="personal-browser-expanded"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="personal-browser-viewport"]')).not.toBeNull();
    expect(model.close).not.toHaveBeenCalled();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-fullscreen-toggle"]')?.click());
    expect(document.querySelector('[data-testid="personal-browser-viewport"]')).not.toBeNull();
    expect(model.close).not.toHaveBeenCalled();
  });

  it.each([
    ["Back", "goBack"],
    ["Forward", "goForward"],
  ] as const)("keeps compact %s available in settings and restores the native page after navigation", async (label, method) => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, canGoForward: true };
    const setBounds = vi.fn(async (bounds: InstafyDesktopPersonalBrowserBounds) => ({
      ...model.status!,
      ...(bounds.occluded ? { previewDataUrl: "data:image/jpeg;base64,AQID" } : {}),
    }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetBounds: setBounds };
    await act(async () => root.render(<PersonalBrowserSurface active compactChrome model={model} />));
    expect(container.querySelector('[aria-label="Back"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const history = document.querySelector('[role="group"][aria-label="Page history"]')!;
    const button = Array.from(history.querySelectorAll("button")).find(candidate => candidate.textContent === label)!;
    expect(button.disabled).toBe(false);
    expect(setBounds.mock.calls.at(-1)?.[0].occluded).toBe(true);
    await act(async () => button.click());
    expect(model[method]).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"][aria-label="Browser settings"]')).toBeNull();
    expect(document.querySelector('[data-testid="personal-browser-overlay-preview"]')).toBeNull();
    expect(setBounds.mock.calls.at(-1)?.[0].occluded).toBe(false);
    expect(model.close).not.toHaveBeenCalled();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
  });

  it.each([
    ["no history", { canGoBack: false, canGoForward: false }],
    ["opening", { state: "opening" as const }],
    ["agent control", { agentControlEnabled: true }],
    ["pending human control", { humanControlReady: false }],
    ["participant control", { tabControlActive: true }],
  ])("disables compact history during %s", async (_label, status) => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, canGoForward: true, ...status };
    await act(async () => root.render(<PersonalBrowserSurface active compactChrome model={model} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Page history"] button'));
    expect(buttons).toHaveLength(2);
    expect(buttons.every(button => button.disabled)).toBe(true);
    await act(async () => buttons.forEach(button => button.click()));
    expect(model.goBack).not.toHaveBeenCalled();
    expect(model.goForward).not.toHaveBeenCalled();
  });

  it("offers routine permission before Resume only on a supporting native host", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, approvalMode: "ask", approvalModes: ["ask", "routine"] };
    await act(async () => root.render(
      <PersonalBrowserSurface active model={model} />,
    ));
    const resume = document.querySelector<HTMLButtonElement>('[data-testid="personal-browser-agent-status"]');
    expect(resume?.tagName).toBe("BUTTON");
    expect(resume?.textContent).toBe("Resume");
    expect(document.querySelectorAll('[aria-label="Resume agent control"]')).toHaveLength(1);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const checkbox = document.querySelector<HTMLInputElement>('[data-testid="personal-browser-routine-approval"]');
    expect(checkbox?.checked).toBe(true);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Resume agent control"]')?.click());
    expect(model.setAgentControlEnabled).toHaveBeenCalledWith(true, "routine");
    await act(async () => checkbox?.click());
    expect(model.setPreferredApprovalMode).toHaveBeenCalledWith("ask");
    model.preferredApprovalMode = "ask";
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Resume agent control"]')?.click());
    expect(model.setAgentControlEnabled).toHaveBeenLastCalledWith(true, "ask");
    const legacyModel = createModel();
    await act(async () => root.render(
      <PersonalBrowserSurface active model={legacyModel} />,
    ));
    expect(document.querySelector('[data-testid="personal-browser-routine-approval"]')).toBeNull();
  });

  it.each([
    { policy: 2, label: "Let Octo browse and read without asking for each site", hint: "Forms, buttons and messages still ask" },
    { policy: undefined, label: "Allow routine browsing without asking each time", hint: "High-impact actions still ask" },
  ])("names what routine allows on Desktop policy $policy", async ({ policy, label, hint }) => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, approvalMode: "ask", approvalModes: ["ask", "routine"],
      ...(policy ? { approvalPolicyVersion: policy } : {}) };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const checkbox = document.querySelector<HTMLInputElement>('[data-testid="personal-browser-routine-approval"]');
    const row = checkbox?.closest('[data-browser-session-safe-zone="true"]');
    expect(row?.textContent).toContain(label);
    expect(row?.textContent).toContain(hint);
  });

  it("keeps location and profile ownership accessible in the compact menu", async () => {
    await act(async () => {
      root.render(
        <BrowserTransportSelector
          checked
          compact
          mode="personal"
          onModeChange={vi.fn()}
          personalAvailable
        />,
      );
    });
    expect(document.querySelector('[data-testid="browser-location-menu"]')?.getAttribute("aria-label")).toBe("Browser location: This device");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-location-menu"]')!.click());
    expect(document.querySelector('[role="group"]')?.getAttribute("aria-label"))
      .toBe("Browser location");
    const personal = document.querySelector<HTMLButtonElement>('[data-testid="browser-transport-personal"]')!;
    const shared = document.querySelector<HTMLButtonElement>('[data-testid="browser-transport-shared"]')!;
    expect(personal.textContent).toContain("This device");
    expect(shared.textContent).toContain("This space");
    expect(personal.getAttribute("aria-label")).toBe("This device");
    expect(personal.getAttribute("aria-pressed")).toBe("true");
    expect(shared.getAttribute("aria-label")).toBe("This space");
    expect(shared.getAttribute("aria-pressed")).toBe("false");
    const personalDescription = document.getElementById(personal.getAttribute("aria-describedby")!)?.textContent;
    expect(personalDescription).toContain("follow you across spaces");
    expect(personalDescription).toContain("not copied to this space's browser or your other devices");
  });

  it("explains that clearing Personal data affects all projects on this device and respects cancellation", async () => {
    const model = createModel();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => {
      root.render(
        <PersonalBrowserSurface active model={model} locationOptions={<span>Personal</span>} />,
      );
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    const clear = document.querySelector<HTMLButtonElement>('[aria-label="Clear personal browser data"]')!;
    await act(async () => clear.click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("across all your projects on this device"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("does not clear Shared Browser, your Instafy sign-in, or your other browsers"));
    expect(model.clearData).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => clear.click());
    expect(model.clearData).toHaveBeenCalledTimes(1);
  });

  it("associates invalid-address feedback with the address field", async () => {
    const model = createModel();
    model.navigationError =
      "Enter an http:// or https:// address. Personal Browser blocks privileged address types.";

    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span data-testid="transport">Personal</span>}
        />,
      );
    });

    const address = document.querySelector<HTMLInputElement>(
      '[data-testid="personal-browser-address"]',
    );
    const alert = document.querySelector<HTMLElement>('[role="alert"]');
    expect(address?.getAttribute("aria-invalid")).toBe("true");
    expect(address?.getAttribute("aria-describedby")).toBe(
      "personal-browser-address-error",
    );
    expect(alert?.id).toBe("personal-browser-address-error");
    expect(alert?.textContent).toContain("blocks privileged address types");
  });

  it("shows an empty address field for a fresh native tab", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, activeTabId: "blank-tab", url: "about:blank" };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Enter an address");
    await act(async () => { input.focus(); setInputValue(input, "example.com"); });
    await act(async () => pressEnter(input));
    expect(model.navigate).toHaveBeenCalledExactlyOnceWith("example.com");
  });

  it("keeps a blank native address empty after navigating to about:blank again", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, activeTabId: "blank-tab", url: "about:blank" };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    await act(async () => { input.focus(); setInputValue(input, "about:blank"); });
    await act(async () => pressEnter(input));
    expect(model.navigate).toHaveBeenCalledExactlyOnceWith("about:blank");
    expect(input.value).toBe("");
  });

  it.each(["https://second.example/", "https://example.com/"])("does not carry a focused address draft to another native tab at %s", async (url) => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, activeTabId: "tab-1" };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    await act(async () => { input.focus(); setInputValue(input, "draft.example"); });
    const changed = { ...model, status: { ...model.status!, activeTabId: "tab-2", url } };
    await act(async () => root.render(<PersonalBrowserSurface active model={changed} />));
    expect(input.value).toBe(url);
    expect(model.navigate).not.toHaveBeenCalled();
    await act(async () => pressEnter(input));
    expect(model.navigate).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("keeps typing during a same-tab redirect, but not an owner change", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, activeTabId: "tab-1" };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    await act(async () => { input.focus(); setInputValue(input, "draft.example"); });
    const redirected = { ...model, status: { ...model.status!, url: "https://redirect.example/" } };
    await act(async () => root.render(<PersonalBrowserSurface active model={redirected} />));
    expect(input.value).toBe("draft.example");
    const newOwner = { ...redirected, ownerId: "owner-2", status: { ...redirected.status, ownerId: "owner-2" } };
    await act(async () => root.render(<PersonalBrowserSurface active model={newOwner} />));
    expect(input.value).toBe("https://redirect.example/");
    expect(model.navigate).not.toHaveBeenCalled();
  });

  it("navigates on Enter, with no Go button beside the address", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false };
    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span>Personal</span>}
        />,
      );
    });
    const address = document.querySelector<HTMLInputElement>(
      '[data-testid="personal-browser-address"]',
    )!;
    expect(container.querySelectorAll('[data-testid="personal-browser-address"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="personal-browser-address-form"]')).toHaveLength(1);
    expect(document.querySelector('[data-testid="personal-browser-go"]')).toBeNull();

    await act(async () => {
      address.focus();
      setInputValue(address, "https://instafy.dev/docs");
    });
    await act(async () => pressEnter(address));

    expect(model.navigate).toHaveBeenCalledWith("https://instafy.dev/docs");
    expect(address.value).toBe("https://instafy.dev/docs");
    expect(document.activeElement).not.toBe(address);
  });

  it("searches typed words with the engine picked in the browser's settings", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false };
    model.searchChoice = {
      engines: [{ id: "duckduckgo", name: "DuckDuckGo" }, { id: "brave", name: "Brave Search" }],
      selected: "duckduckgo",
    };
    await act(async () => {
      root.render(<PersonalBrowserSurface active model={model} />);
    });
    const address = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    expect(address.placeholder).toBe("Search or enter an address");
    await act(async () => {
      address.focus();
      setInputValue(address, "best ramen tokyo");
    });
    await act(async () => pressEnter(address));
    expect(model.navigate).toHaveBeenCalledWith("best ramen tokyo");
    expect(document.activeElement).not.toBe(address);

    const settings = container.querySelector<HTMLButtonElement>('button[aria-label="Browser settings"]')!;
    await act(async () => settings.click());
    const picker = document.querySelector<HTMLElement>('[data-testid="personal-browser-search-engine"]');
    expect(picker).not.toBeNull();
    expect(document.body.textContent).toContain("Search with");
  });

  it("keeps the plain address bar when the Desktop cannot search", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false };
    await act(async () => {
      root.render(<PersonalBrowserSurface active model={model} />);
    });
    const address = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    expect(address.placeholder).toBe("Enter an address");
    const settings = container.querySelector<HTMLButtonElement>('button[aria-label="Browser settings"]')!;
    await act(async () => settings.click());
    expect(document.querySelector('[data-testid="personal-browser-search-engine"]')).toBeNull();
  });

  it("leaves the native page visible when focus and Enter on the address are batched", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false };
    const bridge = deferredBoundsBridge();
    await act(async () => root.render(<PersonalBrowserSurface active historyUserId="reader" model={model} />));
    const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    await act(async () => {
      input.focus();
      pressEnter(input);
    });
    expect(model.navigate).toHaveBeenCalledExactlyOnceWith(model.status!.url);
    expect(document.activeElement).not.toBe(input);
    expect(bridge.latest().bounds).toMatchObject({ visible: true, occluded: false });
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens a remembered address through the native navigation model", async () => {
    localStorage.setItem("instafy:browser-address-history:v1:reader", JSON.stringify([
      { url: "https://remembered.example/article", title: "Remembered article", lastVisitedAt: 1 },
    ]));
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false };
    await act(async () => root.render(
      <PersonalBrowserSurface active historyUserId="reader" model={model} />,
    ));
    const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
    await act(async () => {
      input.focus();
      setInputValue(input, "remembered");
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(model.navigate).toHaveBeenCalledExactlyOnceWith("https://remembered.example/article");
    expect(model.clearNavigationError).toHaveBeenCalled();
    expect(input.value).toBe("https://remembered.example/article");
  });

  it("records only the active owned page and never saves an address draft", async () => {
    const historyKey = "instafy:browser-address-history:v1:reader";
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, title: "Example page" };
    const render = (active: boolean) => root.render(
      <PersonalBrowserSurface active={active} historyUserId="reader" model={model} />,
    );
    await act(async () => render(false));
    expect(localStorage.getItem(historyKey)).toBeNull();
    model.ownerId = null;
    await act(async () => render(true));
    expect(localStorage.getItem(historyKey)).toBeNull();
    model.ownerId = "owner-1";
    model.status.state = "opening";
    await act(async () => render(true));
    expect(localStorage.getItem(historyKey)).toBeNull();
    model.status.state = "ready";
    await act(async () => render(true));
    const saved = JSON.parse(localStorage.getItem(historyKey)!);
    expect(saved).toEqual([{ url: "https://example.com/", title: "Example page", lastVisitedAt: expect.any(Number) }]);
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('[data-testid="personal-browser-address"]')!;
      input.focus();
      setInputValue(input, "https://not-visited.example/");
    });
    expect(JSON.parse(localStorage.getItem(historyKey)!)).toEqual(saved);
  });

  it.each([
    ["inactive", false, { agentControlEnabled: false }],
    ["opening", true, { state: "opening", agentControlEnabled: false }],
    ["agent owned", true, { agentControlEnabled: true }],
    ["participant owned", true, { agentControlEnabled: false, tabControlActive: true }],
    ["handoff pending", true, { agentControlEnabled: false, humanControlReady: false }],
  ] as const)("guards direct address submissions while %s", async (_name, active, status) => {
    const model = createModel();
    model.status = { ...model.status!, ...status };
    await act(async () => root.render(
      <PersonalBrowserSurface active={active} model={model} />,
    ));
    await act(async () => {
      container.querySelector<HTMLFormElement>('[data-testid="personal-browser-address-form"]')!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(model.navigate).not.toHaveBeenCalled();
  });

  it("locks human navigation controls while agent control owns the native view", async () => {
    const model = createModel();
    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span>Personal</span>}
        />,
      );
    });

    const address = document.querySelector<HTMLInputElement>(
      '[data-testid="personal-browser-address"]',
    );
    expect(address?.disabled).toBe(true);
    expect(address?.placeholder).toBe("Pause agent control to navigate");
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Back"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Reload"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Pause agent control"]')).toBeTruthy();
    expect(model.navigate).not.toHaveBeenCalled();
  });

  it("announces opening once and preserves retry focus while recovery is pending", async () => {
    const model = createModel();
    model.status = { ...model.status!, state: "opening", visible: false };
    const renderStatus = async () => {
      await act(async () => root.render(<PersonalBrowserSurface active model={model} locationOptions={<span>Personal</span>} />));
      return document.querySelector<HTMLElement>('[data-testid="personal-browser-state-card"]')!;
    };
    const opening = await renderStatus();
    expect(opening.querySelector('[role="status"]')?.textContent).toContain("Opening Personal Browser");
    expect(opening.querySelector('[role="alert"]')).toBeNull();
    const openingToolbarStatus = document.querySelector('[data-testid="personal-browser-agent-status"]')!;
    expect(openingToolbarStatus.getAttribute("aria-label")).toBe("Starting…");
    expect(openingToolbarStatus.querySelector("svg")).toBeNull();

    model.status = { ...model.status, state: "error", error: "Browser process exited" };
    const error = await renderStatus();
    const retry = error.querySelector<HTMLButtonElement>('button')!;
    await act(async () => { retry.focus(); retry.click(); });
    expect(model.retryOpen).toHaveBeenCalledTimes(1);
    model.recovering = true;
    model.available = false;
    const recovering = await renderStatus();
    expect(recovering.querySelector('[role="status"]')?.textContent).toContain("Reopening Personal Browser");
    expect(recovering.querySelector('[role="alert"]')?.textContent).toContain("Browser process exited");
    expect(recovering.querySelector<HTMLButtonElement>('button')).toBe(retry);
    expect(retry.disabled).toBe(false);
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(retry.hasAttribute("data-pending")).toBe(true);
    expect(document.activeElement).toBe(retry);
    expect(retry.textContent).toContain("Retry");
    expect(retry.textContent).not.toContain("Personal Browser");
    expect(retry.getAttribute("aria-label")).toBe("Retry Personal Browser");
    await act(async () => retry.click());
    expect(model.retryOpen).toHaveBeenCalledTimes(1);

    model.recovering = false;
    const unavailable = await renderStatus();
    expect(unavailable.querySelector<HTMLButtonElement>('button')?.disabled).toBe(true);
    expect(unavailable.querySelector('[role="status"]')).toBeNull();

    // A stale error can remain while the native host reports opening. With no
    // Retry button/spinner present, opening still needs visible progress.
    model.recovering = true;
    model.status = { ...model.status!, state: "opening" };
    const reopening = await renderStatus();
    expect(reopening.querySelector('button')).toBeNull();
    expect(reopening.querySelector('[role="status"]')?.classList.contains("sr-only")).toBe(false);
    expect(reopening.querySelector('[role="status"]')?.textContent).toContain("Reopening Personal Browser");
  });

  it("offers recovery actions and keeps Pause reachable while native control is still enabled", async () => {
    const retryOpen = vi.fn();
    const errorModel = createModel();
    errorModel.retryOpen = retryOpen;
    errorModel.status = {
      ...errorModel.status!,
      state: "error",
      visible: false,
      error: "Browser process exited",
    };

    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={errorModel}
          locationOptions={<span>Personal</span>}
        />,
      );
    });
    const browserRetry = Array.from(document.querySelectorAll("button")).find(
      (button) => button.getAttribute("aria-label") === "Retry Personal Browser",
    );
    expect(browserRetry).toBeTruthy();
    const errorCard = document.querySelector('[data-testid="personal-browser-state-card"]')!;
    expect(errorCard.querySelector('[role="alert"]')?.textContent).toContain("Browser process exited");
    expect(errorCard.textContent?.match(/Browser process exited/g)).toHaveLength(1);
    const toolbarStatus = document.querySelector('[data-testid="personal-browser-agent-status"]')!;
    expect(toolbarStatus.getAttribute("aria-label")).toBe("Unavailable");
    expect(toolbarStatus.getAttribute("title")).toBe("Unavailable");
    expect(Array.from(document.querySelectorAll('[role="alert"]')).filter((alert) => alert.textContent?.includes("Browser process exited"))).toHaveLength(1);
    await act(async () => browserRetry?.click());
    expect(retryOpen).toHaveBeenCalledTimes(1);
    const errorPause = document.querySelector<HTMLButtonElement>('[aria-label="Pause agent control"]');
    expect(errorPause).not.toBeNull();
    await act(async () => errorPause?.click());
    expect(errorModel.setAgentControlEnabled).toHaveBeenCalledExactlyOnceWith(false, undefined);

    const retryAgentControl = vi.fn(async () => null);
    const agentErrorModel = createModel();
    agentErrorModel.agentPhase = "unavailable";
    agentErrorModel.agentError = "Desktop agent stopped";
    agentErrorModel.status = {
      ...agentErrorModel.status!,
      agentControlEnabled: false,
      runtimeId: undefined,
    };
    agentErrorModel.retryAgentControl = retryAgentControl;
    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={agentErrorModel}
          locationOptions={<span>Personal</span>}
        />,
      );
    });
    const agentRetry = document.querySelector<HTMLButtonElement>(
      '[aria-label="Retry agent control"]',
    );
    expect(agentRetry).toBeTruthy();
    expect(document.querySelector('[aria-label="Pause agent control"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="personal-browser-agent-status"]')
        ?.textContent,
    ).toContain("Unavailable");
    expect(
      document.querySelector('[data-testid="personal-browser-feedback"]')
        ?.textContent,
    ).toContain("Desktop agent stopped");
    await act(async () => agentRetry?.click());
    expect(retryAgentControl).toHaveBeenCalledTimes(1);
  });

  it("announces clear-data progress and completion without duplicating the Chat tab", async () => {
    const model = createModel();
    model.clearDataState = "clearing";

    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span data-testid="transport">Personal</span>}
        />,
      );
    });
    expect(container.textContent).toContain("Clearing Personal Browser data…");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(
      document.querySelector<HTMLButtonElement>(
        '[aria-label="Clearing personal browser data"]',
      )?.disabled,
    ).toBe(true);
    expect(document.querySelector('[aria-label="Back to chat"]')).toBeNull();

    model.clearDataState = "succeeded";
    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span>Personal</span>}
        />,
      );
    });
    expect(
      Array.from(document.querySelectorAll('[role="status"]')).some((element) =>
        element.textContent?.includes("Personal Browser data cleared."),
      ),
    ).toBe(true);
    const dismiss = document.querySelector<HTMLButtonElement>(
      '[aria-label="Dismiss browser message"]',
    );
    expect(dismiss).toBeTruthy();
    await act(async () => dismiss?.click());
    expect(container.textContent).not.toContain("Personal Browser data cleared.");

    model.clearDataState = "clearing";
    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span>Personal</span>}
        />,
      );
    });
    model.clearDataState = "succeeded";
    await act(async () => {
      root.render(
        <PersonalBrowserSurface
          active
          model={model}
          locationOptions={<span>Personal</span>}
        />,
      );
    });
    expect(container.textContent).toContain("Personal Browser data cleared.");
  });

  it("occludes the native page for its owner's takeover popup without revoking control on cancel", async () => {
    const model = createModel();
    model.status = { ...model.status!, humanControlReady: false };
    const setBounds = vi.fn(async () => ({}));
    window.instafyDesktop = { personalBrowserSetBounds: setBounds } as unknown as typeof window.instafyDesktop;
    const onContinue = vi.fn(async () => true);
    const render = async () => act(async () => root.render(
      <PersonalBrowserSurface active agentWorking model={model}
        humanInputIdentityKey="conversation-a" onContinueAfterHumanInput={onContinue} />,
    ));
    await render();
    expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ agentWorking: true, occluded: false, ownerId: "owner-1" }));
    model.status = { ...model.status!, ownerId: "another-owner", takeoverRequestId: "unrelated-click" };
    await render();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    model.status = { ...model.status!, ownerId: "owner-1", takeoverRequestId: "surface-click" };
    await render();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ occluded: true }));
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-cancel"]')?.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ occluded: false }));
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    await render();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("never latches another native owner's handoff while reclaim is pending", async () => {
    const model = createModel();
    model.ownerId = null;
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true,
      humanInputRequest: { version: 1, handoffId: "previous-conversation", origin: "https://example.com", createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, fields: [{ label: "Highlighted field 1" }] } };
    model.pendingHandoff = model.status.humanInputRequest!;
    const onContinue = vi.fn(async () => true);
    const render = async () => act(async () => root.render(
      <PersonalBrowserSurface active model={model} humanInputIdentityKey="conversation-b" onContinueAfterHumanInput={onContinue} />,
    ));
    await render();
    expect(container.textContent).not.toContain("Let Octo continue");
    expect(container.textContent).not.toContain("highlighted field");
    model.ownerId = "replacement-owner";
    model.pendingHandoff = null;
    model.status = { ...model.status!, ownerId: "replacement-owner", humanInputRequest: undefined };
    await render();
    expect(container.textContent).not.toContain("Let Octo continue");
    expect(onContinue).not.toHaveBeenCalled();
  });

  function guidedSetup() {
    const model = createModel();
    const url = "https://example.com/settings/keys";
    const guide = {
      firstStep: true,
      url,
      form: <InlineSecretsForm projectId="project-1" secrets={[{ name: "SERVICE_KEY" }]}
        grants={new Map()} onGrantsChanged={vi.fn()} />,
    };
    model.pendingHandoff = { handoffId: "sign-in", expiresAtMs: Date.now() + 600_000 };
    const status = { ...model.status!, url, agentControlEnabled: false, humanControlReady: true };
    const resume = vi.fn(async () => true);
    const finish = vi.fn();
    const setEntry = vi.fn(async ({ url }: { url: string | null }) => ({ ...status, privateEntry: Boolean(url) }));
    window.instafyDesktop = { notify: vi.fn(), personalBrowserSetPrivateEntry: setEntry };
    const render = (update: Partial<InstafyDesktopPersonalBrowserStatus> = {},
      props: Partial<React.ComponentProps<typeof PersonalBrowserSurface>> = {}) => {
      model.status = { ...status, ...update };
      return act(async () => root.render(
        <PersonalBrowserSurface active model={model} humanInputIdentityKey="conversation-a"
          credentialGuide={guide} onContinueAfterHumanInput={resume} onFinishPrivateEntry={finish} {...props} />,
      ));
    };
    const button = (label: string) => [...container.querySelectorAll("button")].find(el => el.textContent === label);
    return { model, guide, resume, finish, setEntry, render, button };
  }

  it("continues once for the current sign-in only when the guide is visible, idle and back at its destination", async () => {
    const { guide, render, resume } = guidedSetup();
    const signal = { signInCompletedHandoffId: "sign-in" };
    await render({ signInCompletedHandoffId: "previous-step" });
    await render({ ...signal, ownerId: "another-owner" });
    await render({ ...signal, url: "https://example.com/verify" });
    await render({ ...signal, humanControlReady: false });
    await render({ ...signal, sharing: true });
    await render(signal, { credentialGuide: { ...guide, firstStep: false } });
    await render(signal, { active: false });
    await render(signal, { agentWorking: true });
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    await render(signal);
    expect(resume).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
    await render(signal);
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Take a fresh snapshot"), "ask", "sign-in");
  });

  it("keeps manual continuation after a failed automatic attempt without replaying the signal", async () => {
    const { render, resume, button } = guidedSetup();
    resume.mockResolvedValueOnce(false);
    await render({ signInCompletedHandoffId: "sign-in" });
    await render({ signInCompletedHandoffId: "sign-in" });
    expect(resume).toHaveBeenCalledTimes(1);
    await act(async () => button("Let Octo continue")!.click());
    expect(resume).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenLastCalledWith(expect.stringContaining("Take a fresh snapshot"), "ask");
  });

  it("respects Stay in control across a redirect even when Desktop detects a completed sign-in", async () => {
    const { render, resume, button } = guidedSetup();
    await render({ url: "https://example.com/login" });
    const guidance = () => container.querySelector('[data-testid="browser-human-input-guidance"]')?.textContent;
    expect(guidance()).toContain("Octo will resume once");
    expect(button("Let Octo continue")!.title).toContain("only if Octo is still waiting");
    await act(async () => button("Stay in control")!.click());
    expect(guidance()).not.toContain("Octo will resume once");
    expect(button("Let Octo continue")!.title).not.toContain("only if Octo is still waiting");
    await render({ signInCompletedHandoffId: "sign-in" });
    expect(resume).not.toHaveBeenCalled();
    await act(async () => button("Let Octo continue")!.click());
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Take a fresh snapshot"), "ask");
  });

  it("mounts the masked key form only after Desktop confirms a private page under human control", async () => {
    const { model, guide, render, setEntry, button } = guidedSetup();
    const open = () => button("Enter key privately");
    const field = () => container.querySelector<HTMLInputElement>('[aria-label="SERVICE_KEY value"]');
    await render();
    expect(open()).toBeUndefined();
    model.pendingHandoff = null;
    await render({ sharing: true });
    expect(open()).toBeUndefined();
    await render({ url: "https://another.example.com/" });
    expect(open()).toBeUndefined();
    await render({ agentControlEnabled: true, humanControlReady: false });
    await act(async () => open()!.click());
    expect(setEntry).toHaveBeenCalledExactlyOnceWith({ ownerId: "owner-1", url: guide.url });
    expect(field()).toBeNull();
    await render({ privateEntry: true, humanControlReady: false });
    expect(field()).toBeNull();
    await render({ privateEntry: true });
    expect(field()?.type).toBe("password");
    expect(container.querySelector('[aria-label="Browser settings"]')).toBeNull();
    await render({ privateEntry: true, sharing: true });
    expect(field()).toBeNull();
  });

  it("closes private entry before returning to Chat when the guide ends with the browser still active", async () => {
    const { model, render, setEntry, finish } = guidedSetup();
    model.pendingHandoff = null;
    await render({ privateEntry: true });
    expect(finish).not.toHaveBeenCalled();
    await render({ privateEntry: true }, { active: true, credentialGuide: null });
    await render({ privateEntry: true }, { active: true, credentialGuide: null });
    expect(setEntry).toHaveBeenCalledExactlyOnceWith({ ownerId: "owner-1", url: null });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(setEntry.mock.invocationCallOrder[0]).toBeLessThan(finish.mock.invocationCallOrder[0]);
    expect(container.querySelector('[aria-label="SERVICE_KEY value"]')).toBeNull();
  });

  it("keeps the explicit continuation when a sign-in redirect beats the first render", async () => {
    const model = createModel();
    model.pendingHandoff = { handoffId: "sign-in", expiresAtMs: Date.now() + 600_000 };
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: false };
    const onContinue = vi.fn(async () => true);
    const render = () => act(async () => root.render(
      <PersonalBrowserSurface active model={model} humanInputIdentityKey="conversation-a" onContinueAfterHumanInput={onContinue} />,
    ));
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-continue"]');
    await render();
    expect(button()).toBeNull();
    model.status = { ...model.status!, humanControlReady: true };
    await render();
    const row = container.querySelector('[data-testid="browser-human-input-row"]');
    const guidance = row?.querySelector('[data-testid="browser-human-input-guidance"]');
    expect(guidance?.textContent).toBe("Finish sign-in or verification first.");
    expect(row?.previousElementSibling?.getAttribute("data-testid")).toBe("personal-browser-page-area");
    expect(guidance?.closest(".sr-only")).toBeNull();
    expect(row?.contains(button())).toBe(true);
    expect(container.querySelectorAll('[data-testid="browser-human-input-continue"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("highlighted field");
    expect(container.querySelector('[aria-label="Resume agent control"]')).toBeNull();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    expect(onContinue).not.toHaveBeenCalled();
    await act(async () => button()!.click());
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Take a fresh snapshot"), "ask");
    expect(button()).toBeNull();

    // A late status carrying the old fields cannot revive a retired handoff.
    const retired = model.pendingHandoff;
    await act(async () => root.render(null));
    model.pendingHandoff = null;
    model.status = { ...model.status!, humanInputRequest: { ...retired, version: 1,
      origin: "https://example.com", createdAtMs: Date.now(), fields: [{ label: "Highlighted field 1" }] } };
    await render();
    expect(button()).toBeNull();
    model.pendingHandoff = { ...retired, expiresAtMs: 1 };
    await render();
    expect(button()).toBeNull();
  });

  it("describes participant control without claiming an agent operation is still stopping", async () => {
    const model = createModel();
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: false, tabControlActive: true };
    await act(async () => root.render(<PersonalBrowserSurface active model={model} />));
    const status = document.querySelector('[data-testid="personal-browser-agent-status"]');
    expect(status?.getAttribute("title")).toContain("participant controls this tab");
    expect(status?.textContent).toBe("Resume");
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Resume agent control"]')?.disabled).toBe(true);
  });

  it("preserves a manual step across participant control without showing a stale AI transition", async () => {
    const model = createModel();
    model.status = { ...model.status!, humanControlReady: false, approvalModes: ["ask", "routine"] };
    model.setAgentControlEnabled = vi.fn(async () => ({ ...model.status!, agentControlEnabled: false, humanControlReady: true }));
    const onContinue = vi.fn(async () => true);
    const render = async (needsAi = false) => act(async () => root.render(
      <PersonalBrowserSurface active model={model} humanInputIdentityKey="conversation-a" onContinueAfterHumanInput={onContinue}
        aiSetup={needsAi ? { message: "Connect an AI for Writer." } : null} />,
    ));
    await render();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-request"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-takeover"]')!.click());
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true };
    await render();
    expect(container.textContent).toContain("Let Octo continue");

    model.status = { ...model.status!, humanControlReady: false, tabControlActive: true };
    await render();
    expect(container.textContent).not.toContain("Let Octo continue");
    expect(container.textContent).not.toContain("Stopping Octo");
    expect(container.textContent).not.toContain("Waiting for agent control to stop");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(document.body.textContent).toContain("Take back control before continuing the AI task.");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(onContinue).not.toHaveBeenCalled();

    model.status = { ...model.status!, humanControlReady: true, tabControlActive: false };
    // A draft mentioning a different, unconnected agent does not change this handoff.
    await render(true);
    expect(container.textContent).toContain("Let Octo continue");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-continue"]')!.click());
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Take a fresh snapshot"), "routine");
  });

  it.each(["routine", "ask"] as const)("makes continuation the only resume route after takeover with %s selected", async (approvalMode) => {
    const model = createModel();
    model.preferredApprovalMode = approvalMode;
    model.status = { ...model.status!, humanControlReady: false, approvalModes: ["ask", "routine"], approvalMode };
    model.setAgentControlEnabled = vi.fn(async () => ({ ...model.status!, agentControlEnabled: false, humanControlReady: true }));
    const onContinue = vi.fn(async () => true);
    const render = async () => act(async () => root.render(
      <PersonalBrowserSurface active model={model} humanInputIdentityKey="conversation-a" onContinueAfterHumanInput={onContinue} />,
    ));
    await render();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-request"]')?.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-takeover"]')?.click());
    expect(model.setAgentControlEnabled).toHaveBeenCalledExactlyOnceWith(false);
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true };
    await render();
    expect(document.querySelector('[aria-label="Resume agent control"]')).toBeNull();
    expect(document.querySelector('[aria-label="Retry agent control"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(document.body.textContent).toContain("choose Let Octo continue");
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Browser settings"]')!.click());
    expect(container.textContent).not.toContain("Choose before Resume");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-continue"]')?.click());
    expect(onContinue).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Take a fresh snapshot"), approvalMode);
    expect(model.setAgentControlEnabled).toHaveBeenCalledTimes(1);
  });

  it("keeps failed handoff retries on continuation while leaving Pause reachable after control resumes", async () => {
    const model = createModel();
    model.agentPhase = "unavailable";
    model.agentError = "The previous continuation could not start";
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true,
      humanInputRequest: { version: 1, handoffId: "pending-manual-step", origin: "https://example.com", createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, fields: [{ label: "Highlighted field 1" }] } };
    model.pendingHandoff = model.status.humanInputRequest!;
    let finish!: (sent: boolean) => void;
    const onContinue = vi.fn().mockResolvedValueOnce(false).mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const render = async () => act(async () => root.render(
      <PersonalBrowserSurface active model={model} humanInputIdentityKey="conversation-a" onContinueAfterHumanInput={onContinue} />,
    ));
    await render();
    expect(document.querySelector('[aria-label="Resume agent control"]')).toBeNull();
    expect(document.querySelector('[aria-label="Retry agent control"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-continue"]')?.click());
    expect(container.textContent).toContain("browser task was not sent");
    expect(document.querySelector('[aria-label="Resume agent control"]')).toBeNull();
    expect(document.querySelector('[aria-label="Retry agent control"]')).toBeNull();
    expect(model.setAgentControlEnabled).not.toHaveBeenCalled();
    expect(model.retryAgentControl).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="browser-human-input-continue"]')?.click());
    model.pendingHandoff = null; // Desktop consumed the one-use handoff.
    model.status = { ...model.status!, agentControlEnabled: true, humanControlReady: false };
    await render();
    expect(document.querySelector('[aria-label="Retry agent control"]')).toBeNull();
    const pause = document.querySelector<HTMLButtonElement>('[aria-label="Pause agent control"]');
    expect(pause).not.toBeNull();
    await act(async () => pause?.click());
    expect(model.setAgentControlEnabled).toHaveBeenCalledExactlyOnceWith(false, undefined);
    model.status = { ...model.status!, agentControlEnabled: false, humanControlReady: true, humanInputRequest: undefined };
    await render();
    await act(async () => finish(false));
    expect(container.textContent).toContain("browser task was not sent");
    expect(container.textContent).toContain("Let Octo continue");
    expect(container.textContent).not.toContain("highlighted field");
    expect(document.querySelector('[aria-label="Resume agent control"]')).toBeNull();
    expect(onContinue).toHaveBeenCalledTimes(2);
  });
});
