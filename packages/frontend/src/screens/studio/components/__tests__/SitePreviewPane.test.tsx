// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import { readMapView } from "../../../../workspace/mapViewSession";
import { SitePreviewPanel } from "../SitePreviewPanel";
import type { UseFileVersion } from "../FileHistory";
import { NO_MOUNTED_SITE_PREVIEWS, SITE_PREVIEW_HEALTH_POLL_MS, SITE_PREVIEW_HEARTBEAT_MS, SitePreviewPane, nextMountedSitePreviews } from "../SitePreviewPane";
import { withHostQuery } from "../previewHost/hostMessages";
import { SITE_LAYOUT_ANSWER_WAIT_MS } from "../previewHost/useSiteHost";
import { holdBrowserOnlyPreview, holdSitePreviewPage, waitForSitePreviewPage } from "../SitePreviewCard";
import { resetFollowStoreForTests, setFollowPresence } from "../previewHost/followStore";

const PREVIEW_ID = "11111111-1111-4111-8111-111111111111";
const FIRST = "https://p-aaaaaaaaaaaaaaaaaaaaaaaaaa--11111111111141118111111111111111.preview.localhost/";
const SECOND = "https://p-bbbbbbbbbbbbbbbbbbbbbbbbbb--11111111111141118111111111111111.preview.localhost/";
const THIRD = "https://p-cccccccccccccccccccccccccc--11111111111141118111111111111111.preview.localhost/";
const TAB = "https://p-dddddddddddddddddddddddddd--11111111111141118111111111111111.preview.localhost/";

const mocks = vi.hoisted(() => ({
  createSitePreviewViewer: vi.fn(),
  getSitePreview: vi.fn(),
  heartbeatSitePreviewViewer: vi.fn(),
  revokeSitePreviewViewer: vi.fn(),
  reserveExternalWindow: vi.fn(),
  openReserved: vi.fn(),
  cancelReserved: vi.fn(),
}));
vi.mock("../../../../services/runtimeController/previews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../services/runtimeController/previews")>();
  return {
    ...actual,
    createSitePreviewViewer: mocks.createSitePreviewViewer,
    getSitePreview: mocks.getSitePreview,
    heartbeatSitePreviewViewer: mocks.heartbeatSitePreviewViewer,
    revokeSitePreviewViewer: mocks.revokeSitePreviewViewer,
  };
});
vi.mock("../../../../utils/openExternalUrl", () => ({ reserveExternalWindow: mocks.reserveExternalWindow }));
vi.mock("../SiteMapHistory", () => ({
  SiteMapHistory: ({ projectId, pageFolder, runtimeId, onUseVersion, onMapVerified }: {
    onMapVerified?: (originId: string | null) => void;
    projectId: string; pageFolder: string; runtimeId?: string; onUseVersion?: UseFileVersion;
  }) => (
    <button data-testid="map-history" data-project={projectId} data-page={pageFolder} data-machine={runtimeId}
      onFocus={() => onMapVerified?.("origin")}
      onClick={() => onUseVersion?.(pageFolder + "/map.config.json", { revision: "a".repeat(40), blobOid: "b".repeat(40) })}>
      History
    </button>
  ),
}));

function record(overrides: Record<string, unknown> = {}) {
  return { previewId: PREVIEW_ID, title: "Docs site", port: 4173, path: "/", runtimeId: "runtime-1",
    status: "active", health: { listening: true, status: 200 }, messageId: null, createdAt: null, ...overrides };
}

const apiError = (status: number, code: string | null = null) => new ControllerApiError({ status, message: `failed (${status})`, code, details: null });

describe("SitePreviewPane", () => {
  let root: Root;
  let container: HTMLDivElement;

  const problemText = () => container.querySelector("[data-testid=site-preview-problem]")?.textContent ?? "";
  async function render(visible = true) {
    await act(async () => root.render(<SitePreviewPane projectId="project-1" previewId={PREVIEW_ID} title="Docs site" visible={visible} />));
    await flush();
  }
  async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); }
  async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
  async function click(selector: string) {
    const element = container.querySelector<HTMLElement>(selector);
    expect(element, selector).not.toBeNull();
    await act(async () => element!.click());
    await flush();
  }
  const frame = () => container.querySelector<HTMLIFrameElement>("[data-testid=site-preview-frame]");
  const pane = () => container.querySelector<HTMLElement>("[data-testid=site-preview-pane]")!;
  async function post(data: unknown, origin: string, source: MessageEventSource | null) {
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, origin, source })); });
    await flush();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    Object.values(mocks).forEach(mock => mock.mockReset());
    const urls = [FIRST, SECOND, THIRD];
    mocks.createSitePreviewViewer.mockImplementation(async (_project: string, _preview: string, options?: { tab?: boolean }) => ({
      viewerUrl: options?.tab ? TAB : urls.shift(), idleTimeoutSeconds: 1800, expiresAt: null,
    }));
    mocks.getSitePreview.mockResolvedValue(record());
    mocks.heartbeatSitePreviewViewer.mockResolvedValue("live");
    mocks.revokeSitePreviewViewer.mockResolvedValue(undefined);
    mocks.openReserved.mockResolvedValue(true);
    mocks.reserveExternalWindow.mockImplementation(() => ({ blocked: false, open: mocks.openReserved, cancel: mocks.cancelReserved }));
    sessionStorage.clear(); localStorage.clear();
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("mints on mount into a sandboxed frame inside the browser bar, and never shows or stores the address", async () => {
    await render();
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID);
    const iframe = frame()!;
    expect(iframe.getAttribute("src")).toBe(withHostQuery(FIRST));
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads");
    expect(iframe.getAttribute("allow")).toBe("fullscreen; clipboard-write");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    const bar = container.querySelector("[data-testid=site-preview-chrome]")!;
    expect(bar.getAttribute("role")).toBe("toolbar");
    expect(container.querySelector("[data-testid=site-preview-title]")?.textContent).toBe("Docs site");
    expect(bar.innerHTML).not.toContain("p-aaaa");
    expect(bar.querySelector('[aria-label="Reload"]')).not.toBeNull();
    expect(bar.querySelector('[aria-label="Open in new tab"]')).not.toBeNull();
    // The tab's × closes the pane; the bar has no second close.
    expect(bar.querySelector('[aria-label*="Close"]')).toBeNull();
    expect(pane().dataset.state).toBe("live");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("p-aaaa");
    expect(JSON.stringify({ ...localStorage })).not.toContain("p-aaaa");
  });

  it("marks the visible frame for keyboard tracking without remounting it when switching to Chat", async () => {
    await render();
    const iframe = frame()!;
    expect(iframe.dataset.siteKeyboard).toBe("true");
    expect(pane().dataset.compactSiteToolbar).toBe("true");
    await render(false);
    expect(frame()).toBe(iframe);
    expect(iframe.dataset.siteKeyboard).toBeUndefined();
    expect(pane().dataset.compactSiteToolbar).toBeUndefined();
    await render(true);
    expect(frame()).toBe(iframe);
    expect(iframe.dataset.siteKeyboard).toBe("true");
  });

  it("uses only the matching preview record for map history and keeps its folder out of the frame", async () => {
    const history = () => container.querySelector<HTMLElement>("[data-testid=map-history]");
    mocks.getSitePreview.mockResolvedValue(record({ title: "sites/fake", path: "/sites/fake" }));
    await render();
    expect(history()).toBeNull();
    mocks.getSitePreview.mockResolvedValue(record({ previewId: "another-preview", pageFolder: "sites/wrong" }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(history()).toBeNull();
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/harbor" }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(history()?.dataset.project).toBe("project-1");
    expect(history()?.dataset.page).toBe("sites/harbor");
    expect(history()?.dataset.machine).toBe("runtime-1");
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/harbor", runtimeId: "replacement" }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(history()?.dataset.machine).toBe("replacement");
    expect(history()?.nextElementSibling?.getAttribute("aria-label")).toBe("Open in new tab");
    expect(frame()?.getAttribute("src")).toBe(withHostQuery(FIRST));
    await render(false);
    expect(history()).toBeNull();
    mocks.getSitePreview.mockResolvedValue(record());
    await render(true);
    expect(history()).toBeNull();
  });

  it("identifies a saved map by visible preview ID and validated map configuration without a viewer URL", async () => {
    const useVersion = vi.fn();
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/harbor" }));
    await act(async () => root.render(
      <SitePreviewPanel id="panel" label="Map" projectId="project-1" scope="chat-1" visiblePreviewId={PREVIEW_ID}
        previews={[{ id: "site", title: "Harbor", previewId: PREVIEW_ID }]} onUseVersion={useVersion} />,
    ));
    await flush();
    expect(useVersion).not.toHaveBeenCalled();
    await click("[data-testid=map-history]");
    expect(useVersion).toHaveBeenCalledExactlyOnceWith(PREVIEW_ID, {
      revision: "a".repeat(40), blobOid: "b".repeat(40), mapConfigPath: "sites/harbor/map.config.json",
    });
  });

  it("shows chat focus only on its live verified map, without resetting or messaging the frame", async () => {
    const status = () => container.querySelector("[data-testid=map-chat-status]");
    const verify = async () => act(async () => container.querySelector<HTMLElement>("[data-testid=map-history]")!.focus());
    const change = vi.fn();
    const place = { previewId: PREVIEW_ID, text: "In chat · Pier", needsTap: false };
    const stale = { ...place, text: "Tap again for chat", needsTap: true };
    const show = async (mapStatus?: typeof place, visiblePreviewId: string | null = PREVIEW_ID) => {
      await act(async () => root.render(
        <SitePreviewPanel id="panel" label="Trip" projectId="project-1" scope="chat-1" visiblePreviewId={visiblePreviewId}
          savedScope='controller:["me","project-1","chat"]' onMapFeature={change}
          previews={[{ id: "site", title: "Harbor", previewId: PREVIEW_ID }]} mapStatus={mapStatus} />,
      ));
      await flush();
    };
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/harbor" }));
    await show(place);
    const original = frame()!;
    await act(async () => original.dispatchEvent(new Event("load")));
    expect(status()).toBeNull();
    await verify();
    expect(status()).toBeNull();
    const ack = { source: "instafy-map", v: 1, type: "layout-ack", payload: { supports: ["map-resume", "map-selection"] } };
    const ready = { source: "instafy-map", v: 1, type: "ready" };
    const origin = new URL(FIRST).origin;
    await post(ack, origin, original.contentWindow);
    await post(ready, origin, original.contentWindow);
    expect(status()?.textContent).toBe(place.text);
    expect(status()?.getAttribute("role")).toBe("status");
    const posted = vi.spyOn(original.contentWindow!, "postMessage");
    await show(stale);
    expect(status()?.textContent).toBe(stale.text);
    expect(frame()).toBe(original);
    expect(posted).not.toHaveBeenCalled();
    // Chat can hide an in-place reload. A visible card and a verified
    // folder alone cannot tell us whether the new page accepts taps.
    await act(async () => original.dispatchEvent(new Event("load")));
    await post(ack, origin, original.contentWindow);
    expect(status()).toBeNull();
    await post(ready, origin, original.contentWindow);
    expect(status()?.textContent).toBe(stale.text);
    await show({ ...place, previewId: "other" });
    expect(status()).toBeNull();
    await show(stale, null);
    expect(status()).toBeNull();
    await show(stale);
    await verify();
    expect(status()?.textContent).toBe(stale.text);
    await show(place);
    expect(status()?.textContent).toBe(place.text);
    await show();
    expect(status()).toBeNull();
    expect(frame()).toBe(original);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(1);
  });

  it("keeps a tap through Chat until a fresh record or map check actually invalidates it", async () => {
    const change = vi.fn();
    const show = async (visible: boolean) => {
      await act(async () => root.render(<SitePreviewPane projectId="project-1" previewId={PREVIEW_ID} title="Trip"
        visible={visible} savedScope='controller:["me","project-1","chat"]' onMapFeature={change} />));
      await flush();
    };
    const verify = async () => act(async () => container.querySelector<HTMLElement>("[data-testid=map-history]")!.focus());
    const origin = new URL(FIRST).origin;
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/harbor" }));
    await show(true);
    const target = frame()!.contentWindow!;
    const send = vi.spyOn(target, "postMessage");
    const base = { source: "instafy-map", v: 1 };
    await verify();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ ...base, type: "layout-ack", payload: { drawn: true, supports: ["map-resume", "map-selection"] } }, origin, target);
    const session = send.mock.calls.find(([m]) => m.type === "map-resume")![0].session;
    frame()!.focus();
    window.dispatchEvent(new Event("blur"));
    await flush();
    const selection = { layerId: "stops", featureId: "pin", configBlobOid: "a".repeat(40), layerBlobOid: "b".repeat(40) };
    await post({ ...base, type: "map-selection", payload: { session, selection } }, origin, target);
    expect(change).toHaveBeenCalledExactlyOnceWith(PREVIEW_ID, expect.objectContaining({ proof: selection }));
    change.mockClear();
    await show(false);
    await show(true);
    expect(change).not.toHaveBeenCalled();
    await verify();
    expect(change).not.toHaveBeenCalled();
    await show(false);
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/other" }));
    await show(true);
    await verify();
    expect(change).toHaveBeenCalledExactlyOnceWith(PREVIEW_ID, "invalidate");
  });

  it.each([false, true])("does not reuse a focus gesture from the previous page (timer completed %s)", async settled => {
    const change = vi.fn();
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: "sites/harbor" }));
    await act(async () => root.render(<SitePreviewPane projectId="project-1" previewId={PREVIEW_ID} title="Trip"
      visible savedScope='controller:["me","project-1","chat"]' onMapFeature={change} />));
    await flush();
    await act(async () => container.querySelector<HTMLElement>("[data-testid=map-history]")!.focus());
    const target = frame()!.contentWindow!;
    const send = vi.spyOn(target, "postMessage");
    const base = { source: "instafy-map", v: 1 };
    const origin = new URL(FIRST).origin;
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    frame()!.focus();
    window.dispatchEvent(new Event("blur"));
    if (settled) await flush();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ ...base, type: "layout-ack", payload: { drawn: true, supports: ["map-resume", "map-selection"] } }, origin, target);
    const session = send.mock.calls.find(([m]) => m.type === "map-resume")![0].session;
    const selection = { layerId: "stops", featureId: "pin", configBlobOid: "a".repeat(40), layerBlobOid: "b".repeat(40) };
    await post({ ...base, type: "map-selection", payload: { session, selection } }, origin, target);
    expect(change).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("blur"));
    await flush();
    await post({ ...base, type: "map-selection", payload: { session, selection } }, origin, target);
    expect(change).toHaveBeenCalledExactlyOnceWith(PREVIEW_ID, expect.objectContaining({ proof: selection }));
  });

  it("resumes a verified chat map on a fresh viewer only and forgets it on loss of access", async () => {
    const scope = { chat: 'controller:["me","project-1","chat"]', folder: "sites/harbor", previewId: PREVIEW_ID };
    const view = { camera: [-8.615, 41.148, 14.5, 24, 32], off: [1594549985], on: [] };
    const ack = { source: "instafy-map", v: 1, type: "layout-ack", payload: { supports: ["ready", "map-resume"] } };
    const ready = { source: "instafy-map", v: 1, type: "ready" };
    const update = (session: string, value = view) => ({ source: "instafy-map", v: 1, type: "map-view", payload: { session, view: value } });
    const show = async (visible: boolean) => {
      await act(async () => root.render(<SitePreviewPane projectId="project-1" previewId={PREVIEW_ID} title="Trip"
        visible={visible} savedScope={scope.chat} />));
      await flush();
    };
    const verify = async () => act(async () => container.querySelector<HTMLElement>("[data-testid=map-history]")!.focus());
    const first = new URL(FIRST).origin;
    const second = new URL(SECOND).origin;
    mocks.getSitePreview.mockResolvedValue(record({ pageFolder: scope.folder }));
    await show(true);
    const target = frame()!.contentWindow!;
    const send = vi.spyOn(target, "postMessage");
    const resumes = () => send.mock.calls.filter(([message]) => message.type === "map-resume");
    await post(ready, first, target);
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post(ack, first, target);
    expect(resumes()).toEqual([]);
    await verify();
    await post(ack, first, target);
    expect(resumes()).toEqual([[{ source: "instafy-host", v: 1, type: "map-resume", session: expect.any(String), view: null }, first]]);
    const session = resumes()[0][0].session;
    await post(update(session), second, target);
    await post(update(session), first, window);
    await post(update("stale"), first, target);
    expect(readMapView(scope)).toBeNull();
    await post(update(session), first, target);
    expect(readMapView(scope)).toEqual(view);
    await show(false);
    await post(update(session, { ...view, off: [] }), first, target);
    expect(readMapView(scope)).toEqual(view);
    await show(true);
    await post({ type: "instafy-preview", status: 401 }, first, target);
    const fresh = frame()!.contentWindow!;
    const next = vi.spyOn(fresh, "postMessage");
    await verify();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post(ack, second, fresh);
    await post(ready, first, fresh);
    expect(next.mock.calls.some(([m]) => m.type === "map-resume")).toBe(false);
    await post(ready, second, fresh);
    expect(next).toHaveBeenCalledWith({ source: "instafy-host", v: 1, type: "map-resume", session: expect.any(String), view }, second);
    await post(update(session, { ...view, off: [] }), second, fresh);
    expect(readMapView(scope)).toEqual(view);
    expect(JSON.stringify(localStorage)).not.toContain("-8.615");
    expect(JSON.stringify(sessionStorage)).not.toContain("preview.localhost");
    mocks.getSitePreview.mockRejectedValueOnce(apiError(403));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(readMapView(scope)).toBeNull();
  });

  it("ignores an older map response after access was revoked", async () => {
    const history = () => container.querySelector("[data-testid=map-history]");
    const map = record({ pageFolder: "sites/harbor" });
    mocks.getSitePreview.mockResolvedValue(map);
    await render();
    expect(history()).not.toBeNull();
    let resolve!: (value: typeof map) => void;
    mocks.getSitePreview.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await click("[data-testid=site-preview-reload]");
    mocks.getSitePreview.mockRejectedValueOnce(apiError(403));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(history()).toBeNull();
    await act(async () => resolve(map));
    expect(history()).toBeNull();
    expect(pane().dataset.state).toBe("no_access");
  });

  it("is one row on a phone: Present and Open in new tab sit beside the title, never on a row of their own", async () => {
    const bar = () => container.querySelector<HTMLElement>("[data-testid=site-preview-chrome]")!;
    const contextRow = () => bar().querySelector<HTMLElement>("[data-testid=browser-chrome-context-row]")!;
    const viewport = (wide: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
      matches: wide, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    }));
    try {
      // a phone (narrower than 640 px): the bar never wraps its controls onto a second row
      viewport(false);
      await render();
      expect(bar().className).not.toContain("flex-wrap");
      expect(contextRow().className).not.toContain("basis-full");
      expect(contextRow().querySelector('[aria-label="Open in new tab"]')).not.toBeNull();
      // a wider screen keeps the bar it had
      await act(async () => root.unmount());
      root = createRoot(container);
      viewport(true);
      await render();
      expect(bar().className).toContain("max-[540px]:flex-wrap");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a phone's follow chip on a row of its own: beside the title it squeezed the title out and pushed Open in new tab off a narrow screen", async () => {
    const contextRow = () => container.querySelector<HTMLElement>("[data-testid=site-preview-chrome] [data-testid=browser-chrome-context-row]")!;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    }));
    try {
      // Kim presents this site: the bar shows "Kim is presenting · Follow" and "Present instead"
      setFollowPresence(PREVIEW_ID, { presentationId: "presentation-1", presenter: { id: "kim", name: "Kim" }, state: "live", followers: 0 });
      await render();
      expect(container.querySelector("[data-testid=follow-bar-chip]")?.textContent).toContain("Kim is presenting");
      expect(contextRow().className).toContain("max-[540px]:basis-full");
      expect(contextRow().querySelector('[aria-label="Open in new tab"]')).not.toBeNull();
      // nobody presents any more: one row again
      await act(async () => setFollowPresence(PREVIEW_ID, null));
      await flush();
      expect(container.querySelector("[data-testid=follow-bar-chip]")).toBeNull();
      expect(contextRow().className).not.toContain("basis-full");
    } finally {
      vi.unstubAllGlobals();
      resetFollowStoreForTests();
    }
  });

  it("shows one loading signal while opening: the line in the pane, its pill for screen readers only", async () => {
    mocks.createSitePreviewViewer.mockImplementation(() => new Promise(() => {}));
    await render();
    expect(pane().dataset.state).toBe("opening");
    expect(container.querySelector("[data-testid=site-preview-progress]")?.textContent).toContain("Opening Docs site…");
    const pill = container.querySelector<HTMLElement>("[data-testid=site-preview-status]")!;
    expect(pill.classList.contains("sr-only")).toBe(true);
    expect(pill.getAttribute("role")).toBe("status");
    expect(pill.textContent).toBe("Starting…");
  });

  // Local test, Oct 31: after the map card's press the bar's pill read
  // "Starting…" beside the pane's "Opening Seville in 3 days…", though nothing
  // was started: the pill says "Starting…" for a site still being checked
  // (its tunnel's probe not in yet), whose page or opening line is on screen.
  // Review: hidden from sight, it still told screen readers "Starting…".
  it("says nothing is starting while the site is being checked, to anyone: its page, or the line opening it, is the one signal", async () => {
    mocks.getSitePreview.mockResolvedValue(record({ health: null }));
    const pill = () => container.querySelector<HTMLElement>("[data-testid=site-preview-status]");
    const starting = () => Array.from(container.querySelectorAll<HTMLElement>("[role=status]"))
      .some((status) => `${status.getAttribute("aria-label") ?? ""} ${status.textContent ?? ""}`.includes("Starting"));
    await render();
    expect(pane().dataset.state).toBe("checking");
    expect(frame()).not.toBeNull();
    expect(container.querySelector("[data-testid=site-preview-progress]")?.textContent).toContain("Opening Docs site…");
    expect(pill()).toBeNull();
    expect(starting()).toBe(false);
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await advance(SITE_LAYOUT_ANSWER_WAIT_MS);
    // The page is on screen, and still nothing says it is starting.
    expect(container.querySelector("[data-testid=site-preview-progress]")).toBeNull();
    expect(pill()).toBeNull();
    expect(starting()).toBe(false);
  });

  // A local test: a restarted site's pane was blank for 16 to 26 s, and the
  // map's for 5 to 18 s, with nothing said. Local test, Oct 30: after a
  // press the pane said "Opening …", then "Loading…", then went blank: the
  // line it opened with now stays until the site's first page.
  it("says it is opening the site until its first page loads, Loading… after that, and tells the cards once it has", async () => {
    const shown = vi.fn();
    const stop = waitForSitePreviewPage(PREVIEW_ID, shown);
    await render();
    expect(pane().dataset.state).toBe("live");
    expect(frame()).not.toBeNull();
    expect(container.querySelector("[data-testid=site-preview-progress]")?.textContent).toContain("Opening Docs site…");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    expect(shown).toHaveBeenCalledOnce();
    // A page that never answers the layout sent at its load shows a moment later.
    await advance(SITE_LAYOUT_ANSWER_WAIT_MS);
    expect(container.querySelector("[data-testid=site-preview-progress]")).toBeNull();
    // Reload loads a new frame: blank again until its page loads.
    await click("[data-testid=site-preview-reload]");
    expect(container.querySelector("[data-testid=site-preview-progress]")?.textContent).toContain("Loading…");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await advance(SITE_LAYOUT_ANSWER_WAIT_MS);
    expect(container.querySelector("[data-testid=site-preview-progress]")).toBeNull();
    stop();
  });

  it("asks an opted-in page to reload in place, falling back to a fresh frame if it stalls", async () => {
    await render();
    const first = frame()!;
    const target = first.contentWindow!;
    const origin = new URL(FIRST).origin;
    const acknowledge = async () => {
      await act(async () => first.dispatchEvent(new Event("load")));
      await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["reload"] } }, origin, target);
    };
    await acknowledge();
    const send = vi.spyOn(target, "postMessage");
    await click("[data-testid=site-preview-reload]");
    expect(send).toHaveBeenCalledWith({ source: "instafy-host", v: 1, type: "command", command: { name: "reload", args: {} } }, origin);
    expect(frame()).toBe(first);
    await acknowledge();
    await advance(5_100);
    expect(frame()).toBe(first);
    await click("[data-testid=site-preview-reload]");
    expect(frame()).toBe(first);
    await advance(5_100);
    expect(frame()).not.toBe(first);
    expect(frame()).not.toBeNull();
  });

  // Seen Oct 30: after the map card's press the pane was dark and
  // empty for 2 to 5 s with nothing said. The line went at the frame's load,
  // and the map draws itself after its page loads. A page like that says so
  // in its layout-ack and says `ready` once drawn; the line stays until then.
  it("goes on saying it is opening the site until a page that draws itself after it loads has drawn", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]")?.textContent ?? null;
    const origin = new URL(FIRST).origin;
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["view", "ready"] } }, origin, frame()!.contentWindow);
    await advance(5_000);
    expect(progress()).toContain("Opening Docs site…");
    // From another window it counts for nothing.
    await post({ source: "site-kit", v: 1, type: "ready" }, origin, window);
    expect(progress()).toContain("Opening Docs site…");
    await post({ source: "site-kit", v: 1, type: "ready" }, origin, frame()!.contentWindow);
    expect(progress()).toBeNull();
    // Reload: the new page draws again, under "Loading…".
    await click("[data-testid=site-preview-reload]");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["ready"] } }, origin, frame()!.contentWindow);
    expect(progress()).toContain("Loading…");
    await post({ source: "site-kit", v: 1, type: "ready" }, origin, frame()!.contentWindow);
    expect(progress()).toBeNull();
  });

  // Review: a comparison's page shows its own placeholder rows and "Loading…"
  // while it fetches its data, so the pane's line over it made two loading
  // signals, the line on top of the page's own. Until a page that says it
  // draws itself after it loads has drawn, it stays under the line, out of
  // sight: the line is the one signal. A page that never said so shows under
  // the line as it loads, as before.
  it("keeps a page that draws itself after it loads out of sight under its line until it has drawn", async () => {
    const progress = () => container.querySelector<HTMLElement>("[data-testid=site-preview-progress]");
    const covers = () => progress()?.classList.contains("bg-white") ?? false;
    const origin = new URL(FIRST).origin;
    await render();
    expect(progress()?.textContent).toContain("Opening Docs site…");
    expect(covers()).toBe(false);
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    expect(covers()).toBe(false);
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["view", "ready"] } }, origin, frame()!.contentWindow);
    expect(progress()?.textContent).toContain("Opening Docs site…");
    expect(covers()).toBe(true);
    await post({ source: "site-kit", v: 1, type: "ready" }, origin, frame()!.contentWindow);
    expect(progress()).toBeNull();
    // Reload: the new page is out of sight under "Loading…" until it has drawn.
    await click("[data-testid=site-preview-reload]");
    expect(covers()).toBe(false);
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["ready"] } }, origin, frame()!.contentWindow);
    expect(progress()?.textContent).toContain("Loading…");
    expect(covers()).toBe(true);
    await post({ source: "site-kit", v: 1, type: "ready" }, origin, frame()!.contentWindow);
    expect(progress()).toBeNull();
    // One that never says it has drawn shows once the pane stops waiting.
    await click("[data-testid=site-preview-reload]");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["ready"] } }, origin, frame()!.contentWindow);
    expect(covers()).toBe(true);
    await advance(15_000);
    expect(progress()).toBeNull();
  });

  it("shows a page that never said it draws later at its load, and stops waiting for one that never says it has", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]");
    const origin = new URL(FIRST).origin;
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["view", "tap"] } }, origin, frame()!.contentWindow);
    expect(progress()).toBeNull();
    await click("[data-testid=site-preview-reload]");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await post({ source: "site-kit", v: 1, type: "layout-ack", payload: { supports: ["ready"] } }, origin, frame()!.contentWindow);
    expect(progress()).not.toBeNull();
    await advance(14_000);
    expect(progress()).not.toBeNull();
    await advance(1_000);
    expect(progress()).toBeNull();
  });

  // A page can draw before its frame's load event fires (its first view is
  // up while a picture or a font on it still loads): the `ready` it said then
  // is its own, so the pane never goes back to saying it is opening it.
  it("keeps a ready the page said before its frame finished loading", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]")?.textContent ?? null;
    const origin = new URL(FIRST).origin;
    const site = (data: Record<string, unknown>) => post({ source: "site-kit", v: 1, ...data }, origin, frame()!.contentWindow);
    await render();
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    await site({ type: "ready" });
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    // The page acknowledges the layout Studio sends at the load.
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    expect(progress()).toBeNull();
    await advance(10_000);
    expect(progress()).toBeNull();
  });

  it("goes on saying it is opening the site through the frame's load for a page that said before it that it draws later", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]")?.textContent ?? null;
    const origin = new URL(FIRST).origin;
    const site = (data: Record<string, unknown>) => post({ source: "site-kit", v: 1, ...data }, origin, frame()!.contentWindow);
    await render();
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    expect(progress()).toContain("Opening Docs site…");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    // Before the page acknowledges the layout sent at the load: no blink.
    expect(progress()).toContain("Opening Docs site…");
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    expect(progress()).toContain("Opening Docs site…");
    await site({ type: "ready" });
    expect(progress()).toBeNull();
  });

  // Checked in a browser: at the frame's load the line went off for a frame,
  // then came back when the page answered the layout sent at the load and
  // said it draws later. The line now stays until that answer, so it shows
  // from the press to the first draw without a gap.
  it("keeps the line through the frame's load until the page answers the layout sent then", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]")?.textContent ?? null;
    const origin = new URL(FIRST).origin;
    const site = (data: Record<string, unknown>) => post({ source: "site-kit", v: 1, ...data }, origin, frame()!.contentWindow);
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    expect(progress()).toContain("Opening Docs site…");
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    expect(progress()).toContain("Opening Docs site…");
    await site({ type: "ready" });
    expect(progress()).toBeNull();
  });

  it("shows a page that never answers a moment after its load, and a page moving on inside the frame as it loads", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]");
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    expect(progress()).not.toBeNull();
    await advance(SITE_LAYOUT_ANSWER_WAIT_MS - 1);
    expect(progress()).not.toBeNull();
    await advance(1);
    expect(progress()).toBeNull();
    // A link inside the site: no line over the page it opens.
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    expect(progress()).toBeNull();
  });

  // The pane waits for a site's first draw once each time it loads it fresh
  // (the press, Reload). A site that then moves on inside the frame (it
  // reloads itself in place, or opens its next page) shows as it loads, as
  // before, never under "Loading…" once it has drawn.
  it("never says Loading… over a site that moved on inside the frame after it had drawn", async () => {
    const progress = () => container.querySelector("[data-testid=site-preview-progress]")?.textContent ?? null;
    const origin = new URL(FIRST).origin;
    const site = (data: Record<string, unknown>) => post({ source: "site-kit", v: 1, ...data }, origin, frame()!.contentWindow);
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    await site({ type: "ready" });
    expect(progress()).toBeNull();
    // The site reloads itself in place, and its new page draws before its load event fires.
    await site({ type: "ready" });
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await site({ type: "layout-ack", payload: { supports: ["ready"] } });
    expect(progress()).toBeNull();
    await advance(10_000);
    expect(progress()).toBeNull();
  });

  // The frame of a site that stopped answering goes, and a new one loads when
  // it answers again: at the same address, so the page that loaded in the
  // frame before is no sign this one has.
  it("says Loading… over the new frame of a site that answers again, until its page loads", async () => {
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await advance(SITE_LAYOUT_ANSWER_WAIT_MS);
    expect(container.querySelector("[data-testid=site-preview-progress]")).toBeNull();
    mocks.getSitePreview.mockResolvedValue(record({ health: { listening: false, status: null } }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(frame()).toBeNull();
    mocks.getSitePreview.mockResolvedValue(record());
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(frame()?.getAttribute("src")).toBe(withHostQuery(FIRST));
    expect(container.querySelector("[data-testid=site-preview-progress]")?.textContent).toContain("Loading…");
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    await advance(SITE_LAYOUT_ANSWER_WAIT_MS);
    expect(container.querySelector("[data-testid=site-preview-progress]")).toBeNull();
  });

  // A card that started the site waits for its page in a pane: a pane that
  // shows it already, or closes before it loads, ends that wait.
  it("tells the cards when it already shows the page, and when it closes before the page loads", async () => {
    await render();
    await act(async () => frame()!.dispatchEvent(new Event("load")));
    const shownAlready = vi.fn();
    const stopShownAlready = waitForSitePreviewPage(PREVIEW_ID, shownAlready);
    expect(shownAlready).toHaveBeenCalledOnce();
    stopShownAlready();
    await click("[data-testid=site-preview-reload]");
    const closed = vi.fn();
    const stopClosed = waitForSitePreviewPage(PREVIEW_ID, closed);
    expect(closed).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    expect(closed).toHaveBeenCalledOnce();
    stopClosed();
    root = createRoot(container);
  });

  it.each([
    ["show its page", holdSitePreviewPage],
    ["say that it only opens in a browser", holdBrowserOnlyPreview],
  ])("leaves a card nothing to wait for until the last of two panes that %s is gone", (_name, hold) => {
    const waits = () => {
      const shown = vi.fn();
      waitForSitePreviewPage(PREVIEW_ID, shown)();
      return shown.mock.calls.length === 0;
    };
    const [first, second] = [hold(PREVIEW_ID), hold(PREVIEW_ID)];
    expect(waits()).toBe(false);
    first();
    expect(waits()).toBe(false);
    second();
    expect(waits()).toBe(true);
  });

  // Dec 26, the iPhone app in the simulator: the browser refused to show a page from Instafy's page server in the
  // frame, and the pane stayed empty with nothing said, but for "Live" to screen readers. The controller now says with
  // the viewer session whether the page lists the address Studio is open at.
  describe("where the browser would refuse to show the site in a frame", () => {
    /** What the controller says of the address from the next session on; undefined: nothing (an older one, or a site without a list). */
    function listed(studioOriginListed: boolean | undefined) {
      const mint = mocks.createSitePreviewViewer.getMockImplementation()!;
      mocks.createSitePreviewViewer.mockImplementation(async (...args: unknown[]) => ({ ...await mint(...args), studioOriginListed }));
    }
    const line = () => container.querySelector("[data-testid=site-preview-problem] [role=status]")?.textContent ?? null;
    const buttons = () => [...container.querySelectorAll("[data-testid=site-preview-problem] button")].map(button => button.textContent);
    const pill = () => container.querySelector("[data-testid=site-preview-status]");

    it("says so in one line with one button: no frame, no Live, no heartbeat", async () => {
      listed(false);
      await render();
      expect(pane().dataset.state).toBe("browser_only");
      expect(line()).toBe("This site can't be shown in this app.");
      expect(buttons()).toEqual(["Open in browser"]);
      expect(frame()).toBeNull();
      expect(pill()).toBeNull();
      expect(container.querySelector("[data-testid=site-preview-progress]")).toBeNull();
      await advance(SITE_PREVIEW_HEARTBEAT_MS * 2);
      expect(mocks.heartbeatSitePreviewViewer).not.toHaveBeenCalled();
      expect(line()).toBe("This site can't be shown in this app.");
    });

    it("opens the site in the browser during the press, with a session of its own", async () => {
      const order: string[] = [];
      mocks.reserveExternalWindow.mockImplementation(() => { order.push("reserve"); return { blocked: false, open: mocks.openReserved, cancel: mocks.cancelReserved }; });
      listed(false);
      await render();
      mocks.createSitePreviewViewer.mockClear();
      await click("[data-testid=site-preview-open-browser]");
      expect(order).toEqual(["reserve"]);
      expect(mocks.createSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, { tab: true });
      expect(mocks.openReserved).toHaveBeenCalledExactlyOnceWith(TAB);
      expect(line()).toBe("This site can't be shown in this app.");
      expect(frame()).toBeNull();
    });

    it("still says a stopped site is stopped, and the line again once it runs", async () => {
      listed(false);
      mocks.getSitePreview.mockResolvedValue(record({ status: "revoked", restartable: true }));
      await render();
      expect(pane().dataset.state).toBe("stopped");
      expect(line()).toBe("This site is stopped.");
      expect(buttons()).toEqual(["Start again"]);
      mocks.getSitePreview.mockResolvedValue(record({ restartable: true }));
      await advance(SITE_PREVIEW_HEALTH_POLL_MS);
      expect(line()).toBe("This site can't be shown in this app.");
      expect(frame()).toBeNull();
    });

    it("leaves a card that started the site nothing to wait for, until the site can be shown", async () => {
      const before = vi.fn();
      const stopBefore = waitForSitePreviewPage(PREVIEW_ID, before);
      listed(false);
      await render();
      expect(before).toHaveBeenCalledOnce();
      stopBefore();
      const meanwhile = vi.fn();
      waitForSitePreviewPage(PREVIEW_ID, meanwhile)();
      expect(meanwhile).toHaveBeenCalledOnce();
      // The address was added to the site's list: Reload asks the controller again, with a new session.
      listed(true);
      await click("[data-testid=site-preview-reload]");
      expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, FIRST);
      expect(frame()?.getAttribute("src")).toBe(withHostQuery(SECOND));
      const shown = vi.fn();
      const stopShown = waitForSitePreviewPage(PREVIEW_ID, shown);
      expect(shown).not.toHaveBeenCalled();
      await act(async () => frame()!.dispatchEvent(new Event("load")));
      expect(shown).toHaveBeenCalledOnce();
      stopShown();
    });

    it.each([
      ["the address is on the site's list", true],
      ["the controller says nothing: an older one, or a site without a list", undefined],
    ])("shows the site as ever when %s", async (_name, studioOriginListed) => {
      listed(studioOriginListed);
      await render();
      expect(pane().dataset.state).toBe("live");
      expect(frame()?.getAttribute("src")).toBe(withHostQuery(FIRST));
      expect(pill()?.getAttribute("aria-label")).toBe("Ready: Live");
      expect(line()).toBeNull();
      await advance(SITE_PREVIEW_HEARTBEAT_MS);
      expect(mocks.heartbeatSitePreviewViewer).toHaveBeenCalledOnce();
    });
  });

  it("reads only the broker's status message, only from its own frame and origin", async () => {
    await render();
    const target = frame()!.contentWindow!;
    const origin = new URL(FIRST).origin;
    // Another window at the right origin, the right window at another origin, and other shapes are ignored.
    await post({ type: "instafy-preview", status: 502 }, origin, window);
    await post({ type: "instafy-preview", status: 502 }, "https://attacker.example", target);
    await post({ type: "instafy-preview", status: "502" }, origin, target);
    await post({ type: "something-else", status: 502 }, origin, target);
    await post({ type: "instafy-preview", status: 401 }, "https://attacker.example", target);
    expect(pane().dataset.state).toBe("live");
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(1);
    await post({ type: "instafy-preview", status: 502 }, origin, target);
    expect(pane().dataset.state).toBe("not_responding");
  });

  // Local drive, Oct 28: the stopped pane said "Not responding on port 4173", the broker's own error page showed
  // through its message ("This p… …nding."), and a red Unavailable pill said it a third time.
  it("says a site that stopped answering is stopped, once: no port, no frame behind it, no pill", async () => {
    await render();
    await post({ type: "instafy-preview", status: 502 }, new URL(FIRST).origin, frame()!.contentWindow);
    expect(pane().dataset.state).toBe("not_responding");
    expect(problemText()).toBe("This site is stopped. Ask Octo to start it again.");
    expect(frame()).toBeNull();
    expect(container.querySelector("[data-testid=site-preview-status]")).toBeNull();
    expect(pane().textContent).not.toContain("4173");
    expect(pane().textContent).not.toMatch(/not responding|unavailable/i);
    // Its message is the status a screen reader hears.
    expect(container.querySelector("[data-testid=site-preview-problem] [role=status]")?.textContent).toBe(problemText());
    // The toolbar's Reload stays; the message has no second one.
    expect(container.querySelector("[data-testid=site-preview-problem] button")).toBeNull();
  });

  it("loads the site again, in a new frame, once it answers again", async () => {
    await render();
    mocks.getSitePreview.mockResolvedValue(record({ health: { listening: false, status: null } }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(pane().dataset.state).toBe("not_responding");
    expect(frame()).toBeNull();
    mocks.getSitePreview.mockResolvedValue(record());
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(pane().dataset.state).toBe("live");
    expect(frame()?.getAttribute("src")).toBe(withHostQuery(FIRST));
    expect(problemText()).toBe("");
  });

  it("re-mints once on a 401 from the frame, revoking the old session, then ends on a second", async () => {
    await render();
    await post({ type: "instafy-preview", status: 401 }, new URL(FIRST).origin, frame()!.contentWindow);
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledWith("project-1", PREVIEW_ID, FIRST);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(frame()!.getAttribute("src")).toBe(withHostQuery(SECOND));
    await post({ type: "instafy-preview", status: 401 }, new URL(SECOND).origin, frame()!.contentWindow);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledWith("project-1", PREVIEW_ID, SECOND);
    expect(pane().dataset.state).toBe("ended");
    expect(frame()).toBeNull();
    // Reload is the person's own request for a new session.
    await click("[data-testid=site-preview-reload]");
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(3);
    expect(frame()!.getAttribute("src")).toBe(withHostQuery(THIRD));
  });

  it("sends the heartbeat about once a minute while on screen, and re-mints on 410", async () => {
    await render();
    expect(mocks.heartbeatSitePreviewViewer).not.toHaveBeenCalled();
    await advance(SITE_PREVIEW_HEARTBEAT_MS);
    expect(mocks.heartbeatSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, FIRST, expect.any(AbortSignal));
    mocks.heartbeatSitePreviewViewer.mockResolvedValueOnce("gone");
    await advance(SITE_PREVIEW_HEARTBEAT_MS);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(frame()!.getAttribute("src")).toBe(withHostQuery(SECOND));
    // A live beat after the new session clears the once-guard: a later 410 re-mints again.
    await advance(SITE_PREVIEW_HEARTBEAT_MS);
    mocks.heartbeatSitePreviewViewer.mockResolvedValueOnce("gone");
    await advance(SITE_PREVIEW_HEARTBEAT_MS);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(3);
    // Off screen: no heartbeat and no health polls.
    await render(false);
    const beats = mocks.heartbeatSitePreviewViewer.mock.calls.length;
    const polls = mocks.getSitePreview.mock.calls.length;
    await advance(SITE_PREVIEW_HEARTBEAT_MS * 3);
    expect(mocks.heartbeatSitePreviewViewer).toHaveBeenCalledTimes(beats);
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(polls);
  });

  it("re-mints on a 410 heartbeat only once in a row", async () => {
    mocks.heartbeatSitePreviewViewer.mockResolvedValue("gone");
    await render();
    await advance(SITE_PREVIEW_HEARTBEAT_MS);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    await advance(SITE_PREVIEW_HEARTBEAT_MS);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(pane().dataset.state).toBe("ended");
  });

  it("polls health every 15 seconds while on screen", async () => {
    await render();
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(1);
    mocks.getSitePreview.mockResolvedValue(record({ health: { listening: false, status: null } }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(2);
    expect(pane().dataset.state).toBe("not_responding");
    mocks.getSitePreview.mockResolvedValue(record({ status: "revoked" }));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(pane().dataset.state).toBe("stopped");
    expect(frame()).toBeNull();
  });

  it.each([
    ["the broker could not probe the site", { health: null }],
    ["the tunnel is not active yet", { status: "issuing" }],
  ])("reads Checking, never Live, while %s, and keeps the frame", async (_name, overrides) => {
    mocks.getSitePreview.mockResolvedValue(record(overrides));
    await render();
    expect(pane().dataset.state).toBe("checking");
    expect(frame()).not.toBeNull();
  });

  it("revokes its session when it unmounts (the tab's ×)", async () => {
    await render();
    expect(mocks.revokeSitePreviewViewer).not.toHaveBeenCalled();
    await act(async () => root.render(<></>));
    await flush();
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, FIRST);
  });

  it("revokes its session, in a request that outlives the page, when Studio is closed or reloaded", async () => {
    await render();
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    await flush();
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, FIRST, { keepalive: true });
    // The pane is still mounted; unmounting later does not revoke the same session twice.
    await act(async () => root.render(<></>));
    await flush();
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledTimes(1);
  });

  it("opens a new session when the page comes back from the back-forward cache", async () => {
    await render();
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    // A page shown normally (not restored) asks for nothing.
    await act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false })); });
    await flush();
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(1);
    await act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
    await flush();
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(frame()?.getAttribute("src")).toBe(withHostQuery(SECOND));
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledTimes(1);
  });

  it("says too many previews were opened on a 429, and Reload asks again", async () => {
    mocks.createSitePreviewViewer.mockRejectedValueOnce(apiError(429));
    await render();
    expect(pane().dataset.state).toBe("busy");
    expect(frame()).toBeNull();
    expect(problemText()).toContain("Too many previews opened");
    expect(problemText()).not.toContain("session ended");
    await click("[data-testid=site-preview-problem] button");
    expect(pane().dataset.state).toBe("live");
    expect(frame()?.getAttribute("src")).toBe(withHostQuery(FIRST));
  });

  // Live test, Oct 27: the open tab of a site Octo then stopped (and closed)
  // said "Too many previews opened" after a single open. The frame's 401 asked
  // for one new session, the controller said the site had stopped, and the
  // pane took its last Live health as the site being back, so it asked again
  // and again until the controller's 20-a-minute limit answered 429.
  it("asks for one new session when a stopped site's frame loses its session, not one per answer", async () => {
    await render();
    expect(pane().dataset.state).toBe("live");
    // Octo stops the site and closes its preview: sessions end, mints are refused.
    let refusals = 0;
    mocks.createSitePreviewViewer.mockImplementation(async () => {
      refusals += 1;
      throw apiError(refusals > 20 ? 429 : 409);
    });
    mocks.getSitePreview.mockResolvedValue(record({ status: "revoked", health: null }));
    await post({ type: "instafy-preview", status: 401 }, new URL(FIRST).origin, frame()!.contentWindow);
    await advance(1_000);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(pane().dataset.state).toBe("stopped");
    expect(problemText()).not.toContain("Too many previews opened");
    // It keeps checking the record, slowly, and asks for nothing more while the site is down.
    await advance(SITE_PREVIEW_HEALTH_POLL_MS * 4);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    expect(pane().dataset.state).toBe("stopped");
  });

  it("revokes a session that arrives after the pane unmounted", async () => {
    let resolve!: (value: unknown) => void;
    mocks.createSitePreviewViewer.mockImplementationOnce(() => new Promise(next => { resolve = next; }));
    await render();
    await act(async () => root.render(<></>));
    await act(async () => resolve({ viewerUrl: FIRST, idleTimeoutSeconds: null, expiresAt: null }));
    await flush();
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledWith("project-1", PREVIEW_ID, FIRST);
  });

  it.each([
    ["503 previews_unavailable", apiError(503, "previews_unavailable")],
    ["a controller without preview routes", apiError(404, "preview_routes_missing")],
  ])("says previews are not available, with no frame, on %s", async (_name, error) => {
    mocks.createSitePreviewViewer.mockRejectedValueOnce(error);
    await render();
    expect(pane().dataset.state).toBe("unavailable");
    expect(frame()).toBeNull();
    expect(problemText()).toContain("Previews are not available here");
    // Nothing else is asked of a server without previews.
    await advance(SITE_PREVIEW_HEARTBEAT_MS * 2);
    expect(mocks.getSitePreview).not.toHaveBeenCalled();
    expect(mocks.heartbeatSitePreviewViewer).not.toHaveBeenCalled();
  });

  it("says a preview that no longer exists is closed, not that the server has no previews", async () => {
    mocks.createSitePreviewViewer.mockRejectedValueOnce(apiError(404));
    await render();
    expect(pane().dataset.state).toBe("missing");
    expect(problemText()).toContain("This preview no longer exists");
    expect(problemText()).not.toContain("not available");
    expect(container.querySelector("[data-testid=site-preview-problem] button")).toBeNull();
  });

  it("tells a person who lost access so, with no Reload and no frame", async () => {
    mocks.createSitePreviewViewer.mockRejectedValueOnce(apiError(403));
    await render();
    expect(pane().dataset.state).toBe("no_access");
    expect(problemText()).toContain("You can't open this preview");
    expect(problemText()).not.toContain("Ask Octo to start it");
    expect(container.querySelector("[data-testid=site-preview-problem] button")).toBeNull();
    expect(frame()).toBeNull();
  });

  it("stops the heartbeat and polls once health says the preview is gone or forbidden", async () => {
    await render();
    mocks.getSitePreview.mockRejectedValue(apiError(403));
    await advance(SITE_PREVIEW_HEALTH_POLL_MS);
    expect(pane().dataset.state).toBe("no_access");
    expect(frame()).toBeNull();
    const polls = mocks.getSitePreview.mock.calls.length;
    await advance(SITE_PREVIEW_HEARTBEAT_MS * 3);
    expect(mocks.heartbeatSitePreviewViewer).not.toHaveBeenCalled();
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(polls);
  });

  it("keeps no heartbeat for a stopped site whose frame is hidden", async () => {
    mocks.getSitePreview.mockResolvedValue(record({ status: "revoked" }));
    await render();
    expect(pane().dataset.state).toBe("stopped");
    await advance(SITE_PREVIEW_HEARTBEAT_MS * 2);
    expect(mocks.heartbeatSitePreviewViewer).not.toHaveBeenCalled();
  });

  it("checks the session as soon as it is shown again, and may re-mint once more", async () => {
    await render();
    // Re-mint, then hide before a live beat clears the once-guard.
    await post({ type: "instafy-preview", status: 401 }, new URL(FIRST).origin, frame()!.contentWindow);
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(2);
    await render(false);
    await advance(31 * 60_000);
    expect(mocks.heartbeatSitePreviewViewer).not.toHaveBeenCalled();
    mocks.heartbeatSitePreviewViewer.mockResolvedValueOnce("gone");
    await render(true);
    // At once, not a minute later: the idled-out session is noticed on show.
    expect(mocks.heartbeatSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, SECOND, expect.any(AbortSignal));
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(3);
    expect(pane().dataset.state).toBe("live");
    expect(frame()!.getAttribute("src")).toBe(withHostQuery(THIRD));
  });

  it("opens the new tab during the press, then fills it with a separate tab session", async () => {
    const order: string[] = [];
    mocks.reserveExternalWindow.mockImplementation(() => { order.push("reserve"); return { blocked: false, open: mocks.openReserved, cancel: mocks.cancelReserved }; });
    await render();
    const mint = mocks.createSitePreviewViewer.getMockImplementation()!;
    mocks.createSitePreviewViewer.mockImplementation(async (...args: unknown[]) => { order.push("mint"); return mint(...(args as [string, string])); });
    await click("[data-testid=site-preview-open-tab]");
    expect(order).toEqual(["reserve", "mint"]);
    expect(mocks.createSitePreviewViewer).toHaveBeenLastCalledWith("project-1", PREVIEW_ID, { tab: true });
    expect(mocks.openReserved).toHaveBeenCalledExactlyOnceWith(TAB);
    // The pane keeps its own session.
    expect(frame()!.getAttribute("src")).toBe(withHostQuery(FIRST));
    expect(mocks.revokeSitePreviewViewer).not.toHaveBeenCalled();
  });

  it("mints nothing when the browser blocks the new tab, and says so", async () => {
    mocks.reserveExternalWindow.mockReturnValue({ blocked: true, open: mocks.openReserved, cancel: mocks.cancelReserved });
    await render();
    await click("[data-testid=site-preview-open-tab]");
    expect(mocks.createSitePreviewViewer).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(container.querySelector("[data-testid=site-preview-feedback]")?.textContent).toContain("blocked the new tab");
  });

  it("revokes the tab session when the reserved tab cannot show it", async () => {
    mocks.openReserved.mockResolvedValue(false);
    await render();
    await click("[data-testid=site-preview-open-tab]");
    expect(mocks.revokeSitePreviewViewer).toHaveBeenCalledExactlyOnceWith("project-1", PREVIEW_ID, TAB);
    expect(container.querySelector("[data-testid=site-preview-feedback]")?.textContent).toContain("blocked the new tab");
  });

  it("closes the reserved tab when the mint fails", async () => {
    await render();
    mocks.createSitePreviewViewer.mockRejectedValueOnce(apiError(409));
    await click("[data-testid=site-preview-open-tab]");
    expect(mocks.cancelReserved).toHaveBeenCalledOnce();
    expect(mocks.openReserved).not.toHaveBeenCalled();
  });
});

describe("nextMountedSitePreviews", () => {
  it("mounts a preview once shown, keeps it while its tab is open, and keeps identity when unchanged", () => {
    const none = nextMountedSitePreviews(NO_MOUNTED_SITE_PREVIEWS, "scope-1", ["a", "b"], null);
    expect(none).toEqual({ scope: "scope-1", ids: [] });
    expect(nextMountedSitePreviews(none, "scope-1", ["a", "b"], null)).toBe(none);
    const one = nextMountedSitePreviews(none, "scope-1", ["a", "b"], "a");
    expect(one.ids).toEqual(["a"]);
    expect(nextMountedSitePreviews(one, "scope-1", ["a", "b"], null)).toBe(one);
    const two = nextMountedSitePreviews(one, "scope-1", ["a", "b"], "b");
    expect(two.ids).toEqual(["a", "b"]);
    expect(nextMountedSitePreviews(two, "scope-1", ["b"], "b").ids).toEqual(["b"]);
    expect(nextMountedSitePreviews(two, "scope-1", ["a", "b"], "gone")).toBe(two);
  });

  it("carries no pane over into another conversation's scope", () => {
    const mounted = nextMountedSitePreviews(NO_MOUNTED_SITE_PREVIEWS, "scope-1", ["a", "b"], "a");
    const other = nextMountedSitePreviews(mounted, "scope-2", ["a", "b"], null);
    expect(other).toEqual({ scope: "scope-2", ids: [] });
    expect(nextMountedSitePreviews(other, "scope-2", ["a", "b"], "b")).toEqual({ scope: "scope-2", ids: ["b"] });
  });
});
