// @vitest-environment jsdom
// Studio-brokered location in the site preview pane (docs/Previews.md, "Location").
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SITE_PREVIEW_FRAME_ALLOW, SITE_PREVIEW_HEALTH_POLL_MS, SitePreviewPane } from "../SitePreviewPane";
import { listLocationSites, locationSiteStatus, locationSitesStorageKey, resetLocationSitesForTests, setLocationSitesAccount, setLocationStopped } from "../previewHost/locationSites";
import { previewTabLocation } from "../previewHost/PreviewLocation";

const PREVIEW_ID = "11111111-1111-4111-8111-111111111111";
const FIRST = "https://p-aaaaaaaaaaaaaaaaaaaaaaaaaa--11111111111141118111111111111111.preview.localhost/";
const ORIGIN = new URL(FIRST).origin;
const POSITION = { coords: { latitude: 25.05, longitude: 121.53, accuracy: 20, altitude: null, heading: null, speed: null }, timestamp: 1_700_000_000_000 };

const mocks = vi.hoisted(() => ({
  createSitePreviewViewer: vi.fn(),
  getSitePreview: vi.fn(),
  heartbeatSitePreviewViewer: vi.fn(),
  revokeSitePreviewViewer: vi.fn(),
}));
vi.mock("../../../../services/runtimeController/previews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../services/runtimeController/previews")>()),
  createSitePreviewViewer: mocks.createSitePreviewViewer,
  getSitePreview: mocks.getSitePreview,
  heartbeatSitePreviewViewer: mocks.heartbeatSitePreviewViewer,
  revokeSitePreviewViewer: mocks.revokeSitePreviewViewer,
}));

function record(title = "Site preview") {
  return { previewId: PREVIEW_ID, title, port: 4173, path: "/", runtimeId: "runtime-1",
    status: "active", health: { listening: true, status: 200 }, messageId: null, createdAt: null };
}

describe("SitePreviewPane location", () => {
  let root: Root;
  let container: HTMLDivElement;
  let geo: {
    getCurrentPosition: ReturnType<typeof vi.fn>;
    watchPosition: ReturnType<typeof vi.fn>;
    clearWatch: ReturnType<typeof vi.fn>;
    watchers: Map<number, (position: unknown) => void>;
  };
  async function render(visible = true) {
    await act(async () => root.render(<SitePreviewPane projectId="project-1" previewId={PREVIEW_ID} title="Site preview" visible={visible} spaceName="Trips" />));
    await flush();
  }
  async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); }
  async function click(selector: string) {
    const element = container.querySelector<HTMLElement>(selector) ?? document.querySelector<HTMLElement>(selector);
    expect(element, selector).not.toBeNull();
    await act(async () => element!.click());
    await flush();
  }
  async function menu(item: "stop" | "allow" | "sites") {
    await click("[data-testid=site-preview-location]");
    await click(`[data-testid=site-preview-location-${item}]`);
  }
  const frame = () => container.querySelector<HTMLIFrameElement>("[data-testid=site-preview-frame]")!;
  async function post(data: unknown, origin = ORIGIN, source: MessageEventSource | null = frame().contentWindow) {
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, origin, source })); });
    await flush();
  }
  const request = (id: string, extra: Record<string, unknown> = {}) =>
    ({ source: "example-site", v: 1, type: "location-request", payload: { id, ...extra } });
  let sent: { mock: { calls: unknown[][] } };
  const toSite = () => sent.mock.calls.map(call => call[0] as { type?: string; payload?: Record<string, unknown>; caps?: unknown });
  const answers = () => toSite().filter(message => message.type?.startsWith("location"));
  const marker = () => container.querySelector<HTMLElement>("[data-testid=site-preview-chrome] [data-testid=preview-location-marker]");
  async function renderFramed(visible = true) {
    await render(visible);
    sent = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => undefined);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    Object.values(mocks).forEach(mock => mock.mockReset());
    mocks.createSitePreviewViewer.mockResolvedValue({ viewerUrl: FIRST, idleTimeoutSeconds: 1800, expiresAt: null });
    mocks.getSitePreview.mockResolvedValue(record());
    mocks.heartbeatSitePreviewViewer.mockResolvedValue("live");
    mocks.revokeSitePreviewViewer.mockResolvedValue(undefined);
    const watchers = new Map<number, (position: unknown) => void>();
    let next = 1;
    geo = {
      watchers,
      getCurrentPosition: vi.fn((success: (position: unknown) => void) => success(POSITION)),
      watchPosition: vi.fn((success: (position: unknown) => void) => { watchers.set(next, success); return next++; }),
      clearWatch: vi.fn((id: number) => { watchers.delete(id); }),
    };
    Object.defineProperty(navigator, "geolocation", { value: geo, configurable: true });
    localStorage.clear();
    setLocationSitesAccount("user-1");
    resetLocationSitesForTests();
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "geolocation");
    Reflect.deleteProperty(navigator, "userActivation");
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("tells the site to ask Studio, never lets the frame use geolocation itself", async () => {
    await renderFramed();
    await act(async () => frame().dispatchEvent(new Event("load")));
    expect(toSite().find(message => message.type === "layout")).toMatchObject({ caps: { location: "host" } });
    expect(frame().getAttribute("allow")).toBe(SITE_PREVIEW_FRAME_ALLOW);
    expect(frame().getAttribute("allow")).not.toContain("geolocation");
    expect(frame().getAttribute("src")).toContain("instafy_host=studio");
  });

  it("keeps iOS awake only for a visible, answered navigation watch and renews it without coordinates", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
    await renderFramed();
    await post(request("single", { keepScreenAwake: true }));
    await post(request("watch", { watch: true, keepScreenAwake: true }));
    expect(postMessage).not.toHaveBeenCalled();
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(postMessage.mock.calls).toEqual([["hold"]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(postMessage.mock.calls).toEqual([["hold"], ["hold"]]);
    await render(false);
    expect(postMessage).toHaveBeenLastCalledWith("release");
    await render(true);
    expect(postMessage).toHaveBeenCalledTimes(3);
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(postMessage).toHaveBeenLastCalledWith("hold");
    await menu("stop");
    expect(postMessage).toHaveBeenLastCalledWith("release");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(postMessage).toHaveBeenCalledTimes(5);
  });

  it("expands on a real navigation gesture without covering the directions, replacing the frame or restarting GPS", async () => {
    await renderFramed();
    const original = frame();
    Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
    original.focus();
    await post(request("ride", { watch: true, navigation: true, keepScreenAwake: true }));
    const bar = () => container.querySelector("[data-testid=site-navigation-bar]");
    expect(bar()).toBeNull();
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(bar()?.textContent).toContain("can see your location");
    expect(container.querySelector("[data-testid=site-preview-chrome]")).toBeNull();
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector("[role=dialog][aria-modal=true]"));
    await click("[data-testid=site-navigation-back]");
    expect(bar()).toBeNull();
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    expect(marker()?.dataset.watching).toBe("true");
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(bar()).toBeNull();
    await click("[data-testid=site-navigation-expand]");
    expect(bar()).not.toBeNull();
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(bar()).toBeNull();
    await click("[data-testid=site-navigation-expand]");
    expect(frame()).toBe(original);
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    await post({ source: "example-site", v: 1, type: "location-stop", payload: { id: "ride" } });
    expect(bar()).toBeNull();
    expect(container.querySelector("[data-testid=site-navigation-expand]")).toBeNull();
    expect(geo.watchers.size).toBe(0);
    expect(frame()).toBe(original);
  });

  function tapBeforeWebKitMessage() {
    const activation = { isActive: true };
    Object.defineProperty(navigator, "userActivation", { value: activation, configurable: true });
    frame().focus();
    window.dispatchEvent(new Event("blur"));
    // WebKit can lose activation before the cross-origin message reaches Studio.
    activation.isActive = false;
  }

  it("keeps a navigation tap across slow permission prompts but only for its first request", async () => {
    await renderFramed();
    tapBeforeWebKitMessage();
    const bar = () => container.querySelector("[data-testid=site-navigation-bar]");
    await act(async () => { await vi.advanceTimersByTimeAsync(30); });
    await post(request("ride", { watch: true, navigation: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(bar()).toBeNull();
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(bar()).not.toBeNull();
    await post({ source: "example-site", v: 1, type: "location-stop", payload: { id: "ride" } });
    expect(bar()).toBeNull();
  });

  it.each(["consumed", "expired", "hidden"] as const)("ignores a %s navigation tap", async (reason) => {
    await renderFramed();
    tapBeforeWebKitMessage();
    if (reason === "consumed") {
      await post(request("first", { watch: true, navigation: true }));
      await post({ source: "example-site", v: 1, type: "location-stop", payload: { id: "first" } });
    } else if (reason === "expired") {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    } else {
      document.dispatchEvent(new Event("visibilitychange"));
    }
    await post(request("later", { watch: true, navigation: true }));
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(container.querySelector("[data-testid=site-navigation-bar]")).toBeNull();
    expect(container.querySelector("[data-testid=site-navigation-expand]")).not.toBeNull();
  });

  it("offers manual expansion without a gesture and always keeps Studio's location stop accessible", async () => {
    await renderFramed();
    await post(request("trip", { watch: true, navigation: true }));
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(container.querySelector("[data-testid=site-navigation-bar]")).toBeNull();
    await click("[data-testid=site-navigation-expand]");
    await click("[data-testid=site-navigation-stop]");
    expect(geo.watchers.size).toBe(0);
    expect(answers().at(-1)?.type).toBe("location-error");
    expect(container.querySelector("[data-testid=site-navigation-bar]")).toBeNull();
    expect(container.querySelector("[data-testid=site-preview-location]")?.getAttribute("data-stopped")).toBe("true");
  });

  it("answers the frame on screen through Studio, then shows 📍 in the bar and a one-time toast", async () => {
    await renderFramed();
    expect(marker()).toBeNull();
    await post(request("a1", { highAccuracy: true }));
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(geo.getCurrentPosition.mock.calls[0][2]).toMatchObject({ enableHighAccuracy: true });
    expect(answers()).toEqual([{ source: "instafy-host", v: 1, type: "location",
      payload: { id: "a1", coords: { latitude: 25.05, longitude: 121.53, accuracy: 20 }, timestamp: 1_700_000_000_000 } }]);
    expect(sent.mock.calls.every(call => call[1] === ORIGIN)).toBe(true);
    expect(marker()?.getAttribute("aria-label")).toBe("Site preview can see your location");
    expect(container.querySelector("[data-testid=preview-location-toast]")?.textContent).toContain("📍Site preview can see your locationStop");
    expect(listLocationSites()).toEqual([expect.objectContaining({ title: "Site preview", space: "Trips", stopped: false })]);
    // The tab says it too.
    expect(previewTabLocation(PREVIEW_ID, "Site preview").attentionLabel).toBe("can see your location");
    // The toast goes by itself and does not come back for this site.
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    await post(request("a2"));
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    expect(marker()).not.toBeNull();
  });

  it("never answers another frame, another origin, or a hidden pane", async () => {
    await renderFramed();
    await post(request("x"), "https://evil.test");
    await post(request("x"), ORIGIN, window);
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    await render(false);
    // Hidden: the frame stays mounted but gets no position.
    await post(request("h1"));
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    expect(answers()).toEqual([expect.objectContaining({ type: "location-error", payload: { id: "h1", code: "hidden" } })]);
    expect(marker()).toBeNull();
  });

  it("pulses while following, pauses while hidden and ends when the pane goes", async () => {
    await renderFramed();
    await post(request("w1", { watch: true }));
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(answers().at(-1)).toMatchObject({ type: "location", payload: { id: "w1" } });
    expect(marker()?.dataset.watching).toBe("true");
    await render(false);
    expect(geo.watchers.size).toBe(0);
    await render(true);
    expect(geo.watchPosition).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
    root = createRoot(container);
    expect(geo.watchers.size).toBe(0);
  });

  it("pauses GPS on phone lock, and waits for a new personal fix before holding the screen again", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const change = async (value: DocumentVisibilityState) => {
      visibility.mockReturnValue(value);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    };
    try {
      await renderFramed();
      await post(request("ride", { watch: true, navigation: true, keepScreenAwake: true }));
      const old = [...geo.watchers.values()][0];
      await act(async () => old(POSITION));
      await change("hidden");
      expect(geo.watchers.size).toBe(0);
      expect(postMessage.mock.calls).toEqual([["hold"], ["release"]]);
      await post(request("other"));
      expect(answers().at(-1)).toMatchObject({ type: "location-error", payload: { id: "other", code: "hidden" } });
      await render(false);
      await change("visible");
      expect(geo.watchers.size).toBe(0);
      await render(true);
      expect(geo.watchers.size).toBe(1);
      await act(async () => old(POSITION));
      expect(postMessage).toHaveBeenCalledTimes(2);
      expect(answers()).toHaveLength(2);
      await act(async () => [...geo.watchers.values()][0]({ ...POSITION, timestamp: Date.now() }));
      expect(postMessage).toHaveBeenLastCalledWith("hold");
      expect(answers().at(-1)).toMatchObject({ type: "location", payload: { id: "ride" } });
    } finally { visibility.mockRestore(); }
  });

  it("does not restore GPS from a revoked page when returning from the back-forward cache", async () => {
    await renderFramed();
    await post(request("ride", { watch: true, navigation: true }));
    const old = [...geo.watchers.values()][0];
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(geo.watchers.size).toBe(0);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); });
    await flush();
    await act(async () => old(POSITION));
    expect(geo.watchPosition).toHaveBeenCalledOnce();
    expect(geo.watchers.size).toBe(0);
    expect(answers().some(answer => answer.type === "location")).toBe(false);
  });

  it("ends the watch and drops pending answers when the site moves to another page in the frame", async () => {
    await renderFramed();
    // The first load is the page that asked; it keeps its watch.
    await post(request("w1", { watch: true }));
    await act(async () => frame().dispatchEvent(new Event("load")));
    expect(geo.watchers.size).toBe(1);
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    expect(marker()?.dataset.watching).toBe("true");
    let pending: ((position: unknown) => void) | null = null;
    geo.getCurrentPosition.mockImplementation((success: (position: unknown) => void) => { pending = success; });
    await post(request("a1"));
    expect(pending).not.toBeNull();
    // A link or full-page navigation inside the same frame: same window, new document.
    await act(async () => frame().dispatchEvent(new Event("load")));
    await flush();
    expect(geo.clearWatch).toHaveBeenCalledTimes(1);
    expect(geo.watchers.size).toBe(0);
    expect(marker()?.dataset.watching).not.toBe("true");
    const before = answers().length;
    await act(async () => { pending!(POSITION); });
    expect(answers().slice(before).filter(message => message.type === "location")).toEqual([]);
    // The new page can still ask for itself.
    geo.getCurrentPosition.mockImplementation((success: (position: unknown) => void) => success(POSITION));
    await post(request("b1"));
    expect(answers().at(-1)).toMatchObject({ type: "location", payload: { id: "b1" } });
  });

  it("Stop sharing location sticks for the site until Share location again", async () => {
    await renderFramed();
    await post(request("w1", { watch: true }));
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    await click("[data-testid=site-preview-location]");
    expect([...document.querySelectorAll("[role=menuitem]")].map(item => item.textContent)).toEqual(["Stop sharing location", "Sites with your location…"]);
    await click("[data-testid=site-preview-location-stop]");
    expect(answers().at(-1)).toMatchObject({ type: "location-error", payload: { id: "w1", code: "stopped" } });
    expect(geo.watchers.size).toBe(0);
    expect(marker()).toBeNull();
    expect(container.querySelector("[data-testid=site-preview-location]")?.getAttribute("data-stopped")).toBe("true");
    // The site cannot undo it, and it survives a reload of Studio.
    await post(request("a1"));
    expect(answers().at(-1)).toMatchObject({ type: "location-error", payload: { id: "a1", code: "stopped" } });
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    expect(localStorage.getItem(locationSitesStorageKey("user-1"))).toContain("\"stopped\":true");
    resetLocationSitesForTests();
    await post(request("a2"));
    expect(answers().at(-1)).toMatchObject({ type: "location-error", payload: { id: "a2", code: "stopped" } });
    await menu("allow");
    await post(request("a3"));
    expect(answers().at(-1)).toMatchObject({ type: "location", payload: { id: "a3" } });
  });

  it("opens the list of sites with your location from the 📍", async () => {
    await renderFramed();
    expect(container.querySelector("[data-testid=site-preview-location]")).toBeNull();
    await post(request("a1"));
    await menu("sites");
    expect(document.querySelector("[data-testid=location-sites-dialog]")?.textContent).toContain("Sites that can see your location");
    expect([...document.querySelectorAll("[data-testid=location-site-row]")].map(row => row.textContent))
      .toEqual([expect.stringContaining("Site previewTrips · Last sent")]);
  });

  it("the toast's Stop stops the site", async () => {
    await renderFramed();
    await post(request("a1"));
    frame().focus();
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=preview-location-toast-stop]")!.focus());
    await click("[data-testid=preview-location-toast-stop]");
    expect(listLocationSites()[0]?.stopped).toBe(true);
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    expect(document.activeElement).toBe(frame());
  });

  it("dismissing the notice restores focus without stopping the watch or blocking future location", async () => {
    await renderFramed();
    await post(request("watch", { watch: true }));
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    frame().focus();
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss location notice"]')!.focus());
    await click('button[aria-label="Dismiss location notice"]');
    expect(document.activeElement).toBe(frame());
    expect(listLocationSites()[0]?.stopped).toBe(false);
    expect(geo.watchers.size).toBe(1);
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    await post(request("later"));
    expect(answers().at(-1)).toMatchObject({ type: "location", payload: { id: "later" } });
  });

  it("drops the toast when the pane is hidden, so it is not shown again on return", async () => {
    await renderFramed();
    await post(request("a1"));
    expect(container.querySelector("[data-testid=preview-location-toast]")).not.toBeNull();
    await render(false);
    await render(true);
    expect(container.querySelector("[data-testid=preview-location-toast]")).toBeNull();
    expect(marker()).not.toBeNull();
  });

  it("keeps the 📍 and Stop on a running watch when the agent renames the preview", async () => {
    await renderFramed();
    await post(request("w1", { watch: true }));
    await act(async () => { [...geo.watchers.values()][0](POSITION); });
    mocks.getSitePreview.mockResolvedValue(record("Site preview, renamed"));
    await act(async () => { await vi.advanceTimersByTimeAsync(SITE_PREVIEW_HEALTH_POLL_MS); });
    await flush();
    expect(locationSiteStatus(JSON.stringify(["project-1", "Site preview, renamed", 4173, "/"]))).toMatchObject({ received: true, watching: true });
    expect(listLocationSites().map(site => site.title)).toEqual(["Site preview, renamed"]);
    await menu("stop");
    expect(answers().at(-1)).toMatchObject({ type: "location-error", payload: { id: "w1", code: "stopped" } });
    expect(geo.watchers.size).toBe(0);
  });

  it("says where to turn location on when Instafy itself is blocked", async () => {
    geo.getCurrentPosition.mockImplementation((_success: unknown, error: (value: unknown) => void) => error({ code: 1 }));
    await renderFramed();
    await post(request("a1"));
    expect(answers()).toEqual([expect.objectContaining({ type: "location-error", payload: { id: "a1", code: "denied" } })]);
    expect(container.querySelector("[data-testid=preview-location-blocked]")?.textContent).toContain("site settings");
    expect(marker()).toBeNull();
  });

  it("keys a stop by space, title, port and path, so a reopened preview stays stopped", async () => {
    setLocationStopped({ key: JSON.stringify(["project-1", "Site preview", 4173, "/"]), projectId: "project-1", title: "Site preview", space: null }, true);
    await renderFramed();
    await post(request("a1"));
    expect(answers()).toEqual([expect.objectContaining({ type: "location-error", payload: { id: "a1", code: "stopped" } })]);
    await click("[data-testid=site-preview-location]");
    expect([...document.querySelectorAll("[role=menuitem]")].map(item => item.textContent)).toContain("Share location again");
  });
});
