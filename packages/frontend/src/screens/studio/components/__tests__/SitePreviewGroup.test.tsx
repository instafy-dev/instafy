// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchHumanProfile } from "../../../../profile/humanProfileService";
import { isPreviewInvitationVisible } from "../../../../notifications/openConversations";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import {
  PREVIEW_SESSION_EVENT, getPreviewSession, updatePreviewSession, type PreviewSessionSnapshot,
} from "../../../../services/runtimeController/previewSessions";
import { readMapView } from "../../../../workspace/mapViewSession";
import { SitePreviewPane } from "../SitePreviewPane";
import { resetFollowStoreForTests, setFollowAccount } from "../previewHost/followStore";
import { listLocationSites, resetLocationSitesForTests, setLocationSitesAccount, setLocationStopped } from "../previewHost/locationSites";

const previewId = "11111111-1111-4111-8111-111111111111";
const previewGeneration = "a".repeat(64);
const viewerUrl = "https://p-aaaaaaaaaaaaaaaaaaaaaaaaaa--11111111111141118111111111111111.preview.localhost/";
const scope = { projectId: "space", conversationId: "chat", previewId };
const sessionId = "session";
const shareId = "device";
const activities = [{ id: "ski", label: "Skier" }, { id: "board", label: "Snowboarder" }];
const coords = { latitude: 47.29, longitude: 11.4, accuracy: 5 };

vi.mock("../../../../profile/humanProfileService", () => ({ fetchHumanProfile: vi.fn() }));
const photo = { userId: "nora", avatarUrl: "https://images.example.test/photo", displayName: "Private label", bio: "Private bio" };

let pageFolder: string | undefined;
vi.mock("../SiteMapHistory", () => ({
  SiteMapHistory: ({ onMapVerified }: { onMapVerified: (originId: string) => void }) =>
    <button data-testid="map-history" onFocus={() => onMapVerified("origin")}>History</button>,
}));
vi.mock("../../../../services/runtimeController/previews", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../services/runtimeController/previews")>(),
  createSitePreviewViewer: async () => ({ viewerUrl, previewGeneration, idleTimeoutSeconds: 1800, expiresAt: null }),
  getSitePreview: async () => ({ previewId, pageFolder, title: "Slope", port: 4173, path: "/", runtimeId: "runtime",
    status: "active", health: { listening: true, status: 200 }, messageId: null, createdAt: null }),
  heartbeatSitePreviewViewer: async () => "live",
  revokeSitePreviewViewer: async () => {},
}));
vi.mock("../../../../services/runtimeController/previewFollow", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../services/runtimeController/previewFollow")>(),
  getFollowState: async () => ({ presence: null, followers: [] }),
}));
vi.mock("../../../../services/runtimeController/previewSessions", () => ({
  getPreviewSession: vi.fn(), updatePreviewSession: vi.fn(), PREVIEW_SESSION_EVENT: "test-session",
}));

function snapshot(status: "joined" | "invited" | "declined", sharing = false): PreviewSessionSnapshot {
  return {
    session: {
      previewId, previewGeneration, sessionId, conversationId: scope.conversationId, organizerUserId: "nora",
      previewTitle: "Slope", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      members: [
        { userId: "nora", name: "Nora", status: "joined", sharing: status === "joined" },
        { userId: "leo", name: "Leo", status, sharing },
      ],
    },
    shareId: null,
    peers: status === "joined" ? [{ userId: "nora", activity: "ski", ...coords, heading: null, ageMs: 200 }] : [],
  };
}

describe("Group controls in a site preview", () => {
  let root: Root;
  let container: HTMLDivElement;
  let room: PreviewSessionSnapshot;
  const control = (name: string) => document.querySelector<HTMLElement>(`[data-testid=preview-session-${name}]`);
  const frame = () => container.querySelector<HTMLIFrameElement>("[data-testid=site-preview-frame]")!;
  const watchPosition = vi.fn<(receive: (position: unknown) => void) => number>(() => 12);
  const clearWatch = vi.fn();
  const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const refresh = async () => {
    await act(async () => { window.dispatchEvent(new CustomEvent(PREVIEW_SESSION_EVENT, { detail: scope })); });
    await tick();
  };
  const disconnect = async () => {
    const connection = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    await tick();
    return async () => {
      connection.mockReturnValue(true);
      await act(async () => { window.dispatchEvent(new Event("online")); });
      await tick();
    };
  };
  const click = async (name: string) => {
    const button = control(name);
    expect(button, name).not.toBeNull();
    await act(async () => button!.click());
    await tick();
  };
  const fix = async () => {
    await act(async () => watchPosition.mock.calls[0][0]({ coords, timestamp: Date.now() }));
    await tick();
  };
  const holdNextAction = () => {
    let respond!: (result: PreviewSessionSnapshot) => void;
    vi.mocked(updatePreviewSession).mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
    return async (result: PreviewSessionSnapshot) => {
      room = result;
      await act(async () => respond(result));
      await tick();
    };
  };
  async function render(sessionCandidates: { userId: string; name: string }[] = [], supports = ["shared-location"], isPrivateChat?: boolean) {
    await act(async () => root.render(<SitePreviewPane {...scope} title="Slope" visible sessionCandidates={sessionCandidates}
      isPrivateChat={isPrivateChat} />));
    await tick();
    const source = frame().contentWindow!;
    const post = vi.spyOn(source, "postMessage").mockImplementation(() => undefined);
    const data = { source: "site-kit", v: 1, type: "layout-ack", payload: { supports, activities } };
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, source, origin: new URL(viewerUrl).origin })); });
    await tick();
    return () => post.mock.calls.filter(([message]) => message.type === "shared-location");
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(navigator, "geolocation", { value: { watchPosition, clearWatch, getCurrentPosition: vi.fn() }, configurable: true });
    setLocationSitesAccount("leo");
    setFollowAccount("leo");
    vi.mocked(fetchHumanProfile).mockRejectedValue(new Error("No profile"));
    room = snapshot("joined");
    vi.mocked(getPreviewSession).mockImplementation(async () => room);
    vi.mocked(updatePreviewSession).mockImplementation(async (_project, _preview, action) => {
      room = snapshot(action.op === "decline" ? "declined" : "joined", action.op === "fix");
      return action.op === "share" ? { ...room, shareId } : room;
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(navigator, "geolocation");
    Reflect.deleteProperty(navigator, "userActivation");
    pageFolder = undefined;
    sessionStorage.clear();
    localStorage.clear();
    resetLocationSitesForTests();
    setLocationSitesAccount(null);
    resetFollowStoreForTests();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("requires Join before showing peers and a separate Share before starting GPS", async () => {
    room = snapshot("invited");
    const deliveries = await render();
    expect(control("dialog")?.textContent).toContain("Nora invited you");
    expect(fetchHumanProfile).not.toHaveBeenCalled();
    expect(deliveries()).toHaveLength(0);
    expect(updatePreviewSession).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
    const finish = holdNextAction();
    await click("join");
    expect(control("responding")?.textContent).toBe("Joining group…");
    expect(control("join")).toBeNull();
    expect(control("decline")).toBeNull();
    expect(control("share")).toBeNull();
    await finish(snapshot("joined"));
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "join", sessionId });
    expect(deliveries()).toHaveLength(1);
    expect(watchPosition).not.toHaveBeenCalled();
    expect(control("share")?.textContent).toContain("Nora");
    expect(control("dialog")?.textContent).toContain("Sharing resumes automatically");
    await click("share");
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "share", sessionId });
    expect(watchPosition).toHaveBeenCalledOnce();
  });

  it("keeps photos in the open Studio roster, outside the site, invitation and GPS grant", async () => {
    vi.mocked(fetchHumanProfile).mockResolvedValueOnce(photo);
    room = snapshot("invited");
    const deliveries = await render();
    await click("join");
    const roster = control("dialog")!;
    expect(roster.querySelector("img")?.src).toBe(photo.avatarUrl);
    expect(roster.textContent).not.toContain("Private");
    await refresh();
    expect(fetchHumanProfile).toHaveBeenCalledExactlyOnceWith({
      projectId: scope.projectId, userId: "nora", accessToken: null, signal: expect.any(AbortSignal),
    });
    expect(watchPosition).not.toHaveBeenCalled();
    expect(deliveries().length).toBeGreaterThan(0);
    expect(JSON.stringify(deliveries())).not.toMatch(/nora|images.example|Private/);
    await act(async () => roster.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(roster.querySelector("[data-human-avatar]")?.textContent).toBe("NO");
  });

  it("discards a late profile when disconnected and shows initials on a denied or cleared photo", async () => {
    let finish!: (value: typeof photo) => void;
    vi.mocked(fetchHumanProfile).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("Forbidden")).mockResolvedValueOnce({ ...photo, avatarUrl: null });
    await render();
    const reconnect = await disconnect();
    expect(vi.mocked(fetchHumanProfile).mock.calls[0][0].signal?.aborted).toBe(true);
    await reconnect();
    await act(async () => finish(photo));
    expect(control("dialog")?.querySelector("[data-human-avatar]")?.textContent).toBe("NO");
    const resume = await disconnect();
    await resume();
    expect(fetchHumanProfile).toHaveBeenCalledTimes(3);
    expect(control("dialog")?.querySelector("[data-human-avatar]")?.textContent).toBe("NO");
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it("removes a photo when its participant leaves, before any more profile queries", async () => {
    vi.mocked(fetchHumanProfile).mockResolvedValueOnce(photo);
    await render();
    expect(control("dialog")?.querySelector("img")?.src).toBe(photo.avatarUrl);
    room.session!.members[0].status = "left";
    room.peers = [];
    await refresh();
    expect(control("dialog")?.querySelector("[data-human-avatar]")).toBeNull();
    expect(fetchHumanProfile).toHaveBeenCalledOnce();
  });

  it.each(["ended", "joined"])("skips profile reads from a stale roster until the group is checked again (%s)", async status => {
    await render();
    await click("share");
    await fix();
    await click("manage");
    expect(control("disclosure")?.querySelector("[data-human-avatar]")).toBeTruthy();
    await tick(1050);
    vi.mocked(fetchHumanProfile).mockClear().mockResolvedValueOnce(photo);
    let resolve!: (snapshot: PreviewSessionSnapshot) => void;
    vi.mocked(getPreviewSession).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    vi.mocked(updatePreviewSession).mockRejectedValueOnce(new ControllerApiError({ status: 409, code: null, message: "", details: null }));
    await fix();
    await tick(10);
    // Stopping GPS takes the open roster from fullscreen navigation to a dialog.
    expect(clearWatch).toHaveBeenCalledOnce();
    expect(control("dialog")).not.toBeNull();
    expect(fetchHumanProfile).not.toHaveBeenCalled();
    await act(async () => resolve(status === "ended" ? { session: null, shareId: null, peers: [] } : snapshot("joined")));
    await tick();
    expect(fetchHumanProfile).toHaveBeenCalledTimes(status === "ended" ? 0 : 1);
    if (status === "ended") expect(control("dialog")).toBeNull();
    else expect(control("dialog")?.querySelector("img")?.src).toBe(photo.avatarUrl);
  });

  it("keeps activity and pause in the existing fullscreen pane, without a second modal", async () => {
    await render();
    const original = frame();
    await click("share");
    await fix();
    const pane = container.querySelector("[data-testid=site-preview-pane][role=dialog][aria-modal=true]");
    expect(pane).not.toBeNull();
    await click("manage");
    expect(control("manage")?.getAttribute("aria-expanded")).toBe("true");
    expect(control("dialog")).toBeNull();
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    const disclosure = control("disclosure");
    expect(pane!.contains(disclosure)).toBe(true);
    expect(original.tabIndex).toBe(-1);
    const select = disclosure!.querySelector<HTMLSelectElement>("select[aria-label='My activity']")!;
    await act(async () => { select.value = "board"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await tick(1050);
    await fix();
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toMatchObject({ op: "fix", activity: "board" });
    expect(frame()).toBe(original);
    expect(watchPosition).toHaveBeenCalledOnce();
    await act(async () => {
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(control("manage")?.getAttribute("aria-expanded")).toBe("false");
    expect(control("dialog")).toBeNull();
    expect(control("disclosure")).toBeNull();
    expect(container.querySelector("[data-testid=site-preview-pane][aria-modal=true]")).toBe(pane);
    await click("pause");
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "pause", sessionId, shareId });
    expect(clearWatch).toHaveBeenCalledWith(12);
    expect(control("disclosure")).toBeNull();
    expect(original.hasAttribute("tabindex")).toBe(false);
  });

  it("returns to Studio in one press with the group controls open and keeps the current watch", async () => {
    await render();
    const original = frame();
    await click("share");
    await fix();
    await click("manage");
    expect(control("disclosure")).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=site-navigation-back]")!.click());
    await tick();
    expect(control("disclosure")).toBeNull();
    expect(control("dialog")).toBeNull();
    expect(container.querySelector("[data-testid=site-navigation-bar]")).toBeNull();
    expect(frame()).toBe(original);
    expect(watchPosition).toHaveBeenCalledOnce();
    expect(clearWatch).not.toHaveBeenCalled();
  });

  it("keeps an early sharing choice through the first load and revokes on the next document", async () => {
    await render();
    await click("share");
    await act(async () => frame().dispatchEvent(new Event("load")));
    await tick();
    expect(clearWatch).not.toHaveBeenCalled();
    expect(watchPosition).toHaveBeenCalledOnce();
    await act(async () => frame().dispatchEvent(new Event("load")));
    await tick();
    expect(clearWatch).toHaveBeenCalledOnce();
    expect(vi.mocked(updatePreviewSession).mock.calls.map(call => call[2].op)).toEqual(["share", "pause"]);
  });

  it("cuts off a private viewer's pending read synchronously when the frame navigates", async () => {
    const deliveries = await render();
    await act(async () => frame().dispatchEvent(new Event("load")));
    await click("private");
    let finish!: (result: PreviewSessionSnapshot) => void;
    vi.mocked(getPreviewSession).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await refresh();
    const signal = vi.mocked(getPreviewSession).mock.lastCall?.[2];
    expect(signal?.aborted).toBe(false);
    const count = deliveries().length;
    await act(async () => {
      frame().dispatchEvent(new Event("load"));
      expect(signal?.aborted).toBe(true);
      finish(snapshot("joined"));
    });
    await tick(2000);
    expect(deliveries().slice(count).every(([m]) => !m.payload.positions.length)).toBe(true);
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it("offers a private view on reopening and waits for that choice before delivering any position", async () => {
    const deliveries = await render();
    expect(control("private")?.textContent).toBe("View group privately");
    expect(deliveries()).toHaveLength(0);
    await click("private");
    await tick(1100);
    expect(control("dialog")).toBeNull();
    expect(deliveries().length).toBeGreaterThan(0);
    expect(updatePreviewSession).not.toHaveBeenCalled();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it("closes personal saves, chat selection and presentation for a private viewer until the frame is replaced", async () => {
    pageFolder = "sites/slope";
    vi.mocked(getPreviewSession).mockResolvedValueOnce({ session: null, peers: [], shareId: null });
    const saved = { chat: 'controller:["leo","space","chat"]', folder: pageFolder, previewId };
    const change = vi.fn();
    const view = { camera: [11, 47, 12, 0, 0], off: [], on: [] };
    await act(async () => root.render(<SitePreviewPane {...scope} title="Slope" visible
      savedScope={saved.chat} onMapFeature={change} />));
    await tick();
    const target = frame().contentWindow!;
    const sent = vi.spyOn(target, "postMessage").mockImplementation(() => undefined);
    const post = async (type: string, payload: unknown) => {
      const data = { source: "instafy-map", v: 1, type, payload };
      await act(async () => { window.dispatchEvent(new MessageEvent("message", {
        data, source: frame().contentWindow, origin: new URL(viewerUrl).origin,
      })); });
      await tick();
    };
    const verify = async () => act(async () => container.querySelector<HTMLElement>("[data-testid=map-history]")!.focus());
    const ack = { drawn: true, supports: ["map-resume", "map-selection", "shared-location", "view"] };
    await verify();
    await act(async () => frame().dispatchEvent(new Event("load")));
    await post("layout-ack", ack);
    const resumes = () => sent.mock.calls.filter(([m]) => m.type === "map-resume");
    const session = resumes()[0][0].session;
    await post("map-view", { session, view });
    expect(readMapView(saved)).toEqual(view);
    frame().focus();
    window.dispatchEvent(new Event("blur"));
    await tick();
    const selection = { layerId: "stops", featureId: "pin", configBlobOid: "a".repeat(40), layerBlobOid: "b".repeat(40) };
    await post("map-selection", { session, selection });
    expect(change).toHaveBeenCalledWith(previewId, expect.objectContaining({ proof: selection }));
    change.mockClear();
    expect(container.querySelector("[data-testid=follow-present]")).not.toBeNull();
    await refresh();
    await click("private");
    expect(sent.mock.calls.some(([m]) => m.type === "shared-location" && m.payload.positions.length)).toBe(true);
    expect(watchPosition).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledExactlyOnceWith(previewId, "invalidate");
    room.peers = [];
    room.session!.members[0].sharing = false;
    await refresh();
    await post("map-view", { session, view: { ...view, camera: [11.4, 47.29, 15, 0, 0] } });
    await post("map-selection", { session, selection });
    expect(readMapView(saved)).toEqual(view);
    expect(change).toHaveBeenCalledTimes(1);
    await act(async () => frame().dispatchEvent(new Event("load")));
    await post("layout-ack", { ...ack, supports: ["map-resume", "map-selection", "view"] });
    expect(resumes()).toHaveLength(1);
    expect(container.querySelector("[data-testid=follow-present]")).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=site-preview-reload]")!.click());
    await tick();
    // A negated toBe still deep-compares the detached jsdom window on Node 20.
    const replacement = frame().contentWindow!;
    expect(replacement !== target).toBe(true);
    const fresh = vi.spyOn(replacement, "postMessage");
    await verify();
    await act(async () => frame().dispatchEvent(new Event("load")));
    await post("layout-ack", { drawn: true, supports: ["map-resume", "view"] });
    expect(fresh.mock.calls.find(([m]) => m.type === "map-resume")?.[0].view).toEqual(view);
  });

  it("keeps all eight other participants in one compact list above the full group actions", async () => {
    const session = room.session!;
    session.organizerUserId = "leo";
    session.members[0].sharing = false;
    room.peers = [];
    const guests = ["Ada", "Ben", "Fia", "Isa", "Liv", "Mia", "Sam"];
    for (const name of guests) session.members.push({ userId: name, name, status: "invited", sharing: false });
    await render();
    const roster = control("dialog")!.querySelector("ul[aria-label='Other participants']")!;
    expect(roster.classList.contains("gap-1.5")).toBe(true);
    expect([...roster.querySelectorAll("li")].map(row => [...row.children].map(item => item.textContent)))
      .toEqual([["NO", "Nora", "Joined"], ...guests.map(name => [name, "Invited"])]);
    expect(fetchHumanProfile).toHaveBeenCalledOnce();
    const body = roster.parentElement!;
    expect(body.classList.contains("overflow-y-auto")).toBe(true);
    expect(body.querySelector("[aria-label='My activity']")).not.toBeNull();
    expect(["share", "private", "exit"].map(name => control(name)?.textContent))
      .toEqual(["Share location with group", "View group privately", "End session"]);
    await click("exit");
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "end", sessionId });
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it("shows reconnection in place and keeps pause available on a dropped upload", async () => {
    await render();
    await click("share");
    vi.mocked(updatePreviewSession).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await fix();
    expect(control("manage")?.textContent).toContain("Reconnecting");
    expect(control("interrupted")).toBeNull();
    await click("pause");
    await tick(5100);
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "pause", sessionId, shareId });
    expect(clearWatch).toHaveBeenCalledOnce();
    expect(control("interrupted")).toBeNull();
    expect(control("manage")?.textContent).toContain("Group");
  });

  async function startGuidance() {
    const source = frame().contentWindow!;
    Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
    frame().focus();
    const data = { source: "site-kit", v: 1, type: "location-request",
      payload: { id: "route", watch: true, navigation: true, keepScreenAwake: true, highAccuracy: true } };
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, source, origin: new URL(viewerUrl).origin })); });
    await tick();
    await fix();
    return source;
  }

  it("can invite from fullscreen guidance without sharing, leaving the route or restarting GPS", async () => {
    room = { session: null, peers: [], shareId: null };
    await render([{ userId: "nora", name: "Nora" }], ["shared-location"], true);
    const source = await startGuidance();
    expect(control("manage")?.textContent).toContain("Site GPS · Start group");
    expect(control("manage")?.getAttribute("aria-label")).toBe("Site GPS · Start group · Slope");
    expect(container.querySelector("[data-testid=site-navigation-stop]")?.textContent).toBe("Stop GPS");
    expect(container.querySelector("[data-testid=site-navigation-stop]")?.getAttribute("aria-label")).toBe("Stop GPS for Slope");
    await click("manage");
    expect(control("disclosure")?.getAttribute("aria-label")).toBe("Start a group session");
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    expect(control("invite")?.textContent).toBe("Start with Nora");
    expect(control("disclosure")?.querySelector("input[type=checkbox]")).toBeNull();
    expect(control("disclosure")?.textContent).toContain("Starting a group won’t share your location");
    expect(updatePreviewSession).not.toHaveBeenCalled();
    const created = snapshot("joined").session!;
    created.organizerUserId = "leo";
    created.members[0] = { ...created.members[0], status: "invited", sharing: false };
    const finish = holdNextAction();
    await click("invite");
    expect(control("starting")?.textContent).toBe("Starting group…");
    expect(control("invite")).toBeNull();
    await finish({ session: created, peers: [], shareId: null });
    expect(control("disclosure")?.textContent).toContain("Waiting for someone to join");
    expect(control("share")).toBeNull();
    room = { ...room, session: { ...created, members: snapshot("joined").session!.members } };
    await refresh();
    await fix();
    expect(vi.mocked(updatePreviewSession).mock.calls.map(call => call[2])).toEqual([
      { op: "invite", inviteeUserIds: ["nora"], conversationId: scope.conversationId, previewGeneration },
    ]);
    expect(control("share")?.textContent).toContain("Share location with Nora");
    expect(control("private")?.textContent).toBe("View group privately");
    expect([...control("disclosure")!.querySelectorAll("button")].some(button => button.textContent === "Done")).toBe(false);
    expect(control("manage")?.textContent).toContain("Sharing off");
    expect(frame().contentWindow).toBe(source);
    expect(watchPosition).toHaveBeenCalledOnce();
    expect(clearWatch).not.toHaveBeenCalled();
  });

  it("keeps a rejected invitation visible and disabled during the retry delay", async () => {
    room = { session: null, peers: [], shareId: null };
    await render([{ userId: "nora", name: "Nora" }], ["shared-location"], true);
    await click("manage");
    vi.mocked(updatePreviewSession).mockRejectedValueOnce(new ControllerApiError({
      status: 429, message: "Too many active shared sessions", code: null, details: null,
    }));
    await click("invite");
    expect(control("dialog")?.textContent).toContain("Paused sessions still count");
    expect(control("starting")).toBeNull();
    expect(control("invite")?.textContent).toBe("Start with Nora");
    expect(control("invite")?.hasAttribute("disabled")).toBe(true);
    await tick(5000);
    expect(control("invite")?.hasAttribute("disabled")).toBe(false);
    expect(updatePreviewSession).toHaveBeenCalledOnce();
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it("chooses a named subset from the private chat without starting GPS", async () => {
    room = { session: null, peers: [], shareId: null };
    await render([{ userId: "nora", name: "Nora" }, { userId: "kim", name: "Kim" }], ["shared-location"], true);
    await click("manage");
    expect(control("dialog")?.textContent).toContain("2 guests · Nora, Kim");
    expect(control("invite")?.textContent).toBe("Start with this chat");
    await click("invite-choose");
    const boxes = control("dialog")!.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    await act(async () => boxes[1].click());
    expect(control("invite")?.textContent).toBe("Start with Nora");
    expect(updatePreviewSession).not.toHaveBeenCalled();
    await click("invite");
    expect(vi.mocked(updatePreviewSession).mock.calls.map(call => call[2])).toEqual([
      { op: "invite", inviteeUserIds: ["nora"], conversationId: scope.conversationId, previewGeneration },
    ]);
    expect(watchPosition).not.toHaveBeenCalled();
  });

  it.each(["solo", "unsupported", "offline"])("preserves ordinary guidance when group invitations are unavailable (%s)", async mode => {
    room = { session: null, peers: [], shareId: null };
    if (mode === "offline") vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await render(mode === "solo" ? [] : [{ userId: "nora", name: "Nora" }], mode === "unsupported" ? [] : ["shared-location"]);
    await startGuidance();
    expect(control("manage")).toBeNull();
    expect(container.querySelector("[data-testid=site-navigation-stop]")?.textContent).toBe("Stop sharing");
    expect(updatePreviewSession).not.toHaveBeenCalled();
  });

  async function shareDuringGuidance() {
    await render();
    await click("private");
    const source = await startGuidance();
    expect(control("manage")?.textContent).toContain("Sharing off");
    await click("manage");
    await click("share");
    await fix();
    expect(control("manage")?.textContent).toContain("Sharing · Nora");
    return source;
  }

  it("keeps group controls in personal guidance after pausing group sharing", async () => {
    const source = await shareDuringGuidance();
    await click("pause");
    expect(control("manage")?.textContent).toContain("Sharing off");
    expect(container.querySelector("[data-testid=site-navigation-stop]")?.textContent).toBe("Stop GPS");
    expect(clearWatch).not.toHaveBeenCalled();
    await click("manage");
    expect(control("disclosure")?.textContent).toContain("Share location with Nora");
    expect(frame().contentWindow).toBe(source);
  });

  it("releases a group-only screen hold and GPS on offline Pause even before the offline event", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
    const deliveries = await render();
    await click("share");
    await fix();
    expect(postMessage.mock.calls).toEqual([["hold"]]);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await click("pause");
    expect(clearWatch).toHaveBeenCalledOnce();
    expect(deliveries().at(-1)?.[0].payload.positions).toEqual([]);
    await tick(21000);
    expect(postMessage.mock.calls).toEqual([["hold"], ["release"]]);
  });

  it("keeps guidance awake during an outage and resumes sharing with a fresh position and the original grant", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { instafyNavigationScreen: { postMessage } } });
    const source = await shareDuringGuidance();
    expect(postMessage.mock.calls).toEqual([["hold"]]);
    vi.mocked(updatePreviewSession).mockClear();
    const reconnect = await disconnect();
    expect(control("manage")?.textContent).toContain("Reconnecting");
    expect(container.querySelector("[data-testid=site-navigation-bar] [role=status]")?.textContent).toContain("resume automatically");
    expect(control("interrupted")).toBeNull();
    expect(control("pause")?.textContent).toBe("Pause sharing");
    await click("manage");
    expect(control("disclosure")?.textContent).toContain("resume automatically");
    expect(control("disclosure")?.textContent).not.toMatch(/Nora|another device|Sharing location/);
    expect(control("share")).toBeNull();
    expect(control("exit")).toBeNull();
    expect(control("pause")).not.toBeNull();
    await click("manage");
    await fix();
    await tick(21000);
    expect(control("manage")?.textContent).toContain("Reconnecting");
    expect(postMessage.mock.calls).toEqual([["hold"], ["hold"]]);
    expect(clearWatch).not.toHaveBeenCalled();
    room = snapshot("joined");
    await reconnect();
    expect(updatePreviewSession).not.toHaveBeenCalled();
    await fix();
    await tick(1500);
    expect(updatePreviewSession).toHaveBeenCalledOnce();
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toMatchObject({ op: "fix", sessionId, shareId });
    expect(control("manage")?.textContent).toContain("Sharing · Nora");
    expect(control("interrupted")).toBeNull();
    expect(frame().contentWindow).toBe(source);
    expect(watchPosition).toHaveBeenCalledOnce();
    await click("pause");
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=site-navigation-stop]")!.click());
    await tick();
    expect(postMessage.mock.calls).toEqual([["hold"], ["hold"], ["release"]]);
    expect(clearWatch).toHaveBeenCalledOnce();
  });

  it("honors Pause while offline from fullscreen without stopping personal guidance", async () => {
    const source = await shareDuringGuidance();
    const reconnect = await disconnect();
    await tick(10000);
    await click("manage");
    await click("pause");
    expect(control("disclosure")).toBeNull();
    expect(control("pause")).toBeNull();
    expect(control("manage")?.textContent).toContain("Group sharing off");
    expect(container.querySelector("[data-testid=site-navigation-stop]")?.textContent).toBe("Stop GPS");
    await click("manage");
    expect(control("disclosure")?.textContent).not.toMatch(/resume automatically|Nora/);
    expect(control("share")).toBeNull();
    await click("manage");
    room = snapshot("joined");
    vi.mocked(updatePreviewSession).mockClear();
    await reconnect();
    await fix();
    await tick(10000);
    expect(vi.mocked(updatePreviewSession).mock.calls.filter(([, , a]) => a.op !== "pause")).toHaveLength(0);
    expect(control("manage")?.textContent).toContain("Sharing off");
    expect(frame().contentWindow).toBe(source);
    expect(clearWatch).not.toHaveBeenCalled();
    await click("manage");
    expect(control("share")?.textContent).toBe("Share location with Nora");
  });

  it("keeps Pause available in the Studio dialog while disconnected and never restarts group GPS after Pause", async () => {
    await render();
    await click("share");
    await fix();
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=site-navigation-back]")!.click());
    await tick();
    await click("manage");
    const pause = control("pause-dialog");
    expect(pause?.textContent).toBe("Pause sharing");
    const reconnect = await disconnect();
    expect(control("manage")?.textContent).toContain("Reconnecting");
    expect(control("manage")?.getAttribute("aria-label")).toContain("Reconnecting");
    expect(control("pause-dialog")).toBe(pause);
    expect(control("dialog")?.textContent).toContain("resume automatically");
    expect(control("dialog")?.textContent).not.toContain("Nora");
    expect(control("exit")).toBeNull();
    await click("pause-dialog");
    expect(clearWatch).toHaveBeenCalledWith(12);
    expect(control("manage")?.textContent).toBe("Group offline");
    room = snapshot("joined");
    await reconnect();
    await tick(10000);
    expect(watchPosition).toHaveBeenCalledOnce();
    await click("manage");
    expect(control("share")?.textContent).toBe("Share location with Nora");
    expect(control("pause-dialog")).toBeNull();
  });

  it("clears the recent sharing warning when a verified retry delivers Pause", async () => {
    await shareDuringGuidance();
    vi.mocked(updatePreviewSession).mockRejectedValueOnce(new TypeError("Pause failed"));
    await click("pause");
    await tick(3100);
    const pauses = vi.mocked(updatePreviewSession).mock.calls.filter(call => call[2].op === "pause");
    expect(pauses.map(call => call[2])).toEqual(Array(2).fill({ op: "pause", sessionId, shareId }));
    expect(control("manage")?.textContent).toContain("Group");
    expect(control("manage")?.textContent).not.toContain("Shared recently");
    await click("manage");
    expect(control("share")?.textContent).toContain("Share location with Nora");
  });

  it("does not mistake an unexpired position for proof of sharing on another device", async () => {
    await shareDuringGuidance();
    vi.mocked(updatePreviewSession)
      .mockRejectedValueOnce(new TypeError("Pause failed"))
      .mockRejectedValueOnce(new TypeError("Pause retry failed"));
    await click("pause");
    await tick(2100);
    expect(control("manage")?.textContent).toContain("Shared recently");
    await click("manage");
    expect(control("disclosure")?.textContent).toContain("Your last location is still visible");
    expect(control("disclosure")?.textContent).not.toContain("sharing from another device");
    room = snapshot("joined");
    await tick(6000);
    expect(control("share")?.textContent).toContain("Share location with Nora");
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "pause", sessionId, shareId });
  });

  it("allows GPS from Group after Stop GPS and waits for a separate Share before restarting", async () => {
    const source = await shareDuringGuidance();
    await click("pause");
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=site-navigation-stop]")!.click());
    await tick();
    expect(clearWatch).toHaveBeenCalledOnce();
    expect(listLocationSites()[0].stopped).toBe(true);
    vi.mocked(updatePreviewSession).mockClear();
    await click("manage");
    expect(control("allow-gps")?.textContent).toBe("Allow GPS for this site");
    expect(control("share")).toBeNull();
    await click("private");
    expect(listLocationSites()[0].stopped).toBe(true);
    await click("manage");
    await click("allow-gps");
    await tick(1100);
    expect(listLocationSites()[0].stopped).toBe(false);
    expect(control("allow-gps")).toBeNull();
    expect(control("share")?.textContent).toBe("Share location with Nora");
    expect(control("private")).not.toBeNull();
    expect(watchPosition).toHaveBeenCalledOnce();
    expect(updatePreviewSession).not.toHaveBeenCalled();
    expect(frame().contentWindow).toBe(source);
    await click("share");
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "share", sessionId });
    expect(watchPosition).toHaveBeenCalledTimes(2);
    await act(async () => watchPosition.mock.calls[1][0]({ coords, timestamp: Date.now() }));
    await tick();
    expect(control("manage")?.textContent).toContain("Sharing · Nora");
  });

  it("offers the same recovery when another Studio control stops GPS during sharing", async () => {
    await render();
    await click("share");
    await fix();
    await act(async () => setLocationStopped(listLocationSites()[0].key, true));
    await tick(1100);
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "pause", sessionId, shareId });
    await click("manage");
    await click("allow-gps");
    expect(control("dialog")?.textContent).not.toContain("pin menu");
    expect(control("share")?.textContent).toBe("Share location with Nora");
    expect(watchPosition).toHaveBeenCalledOnce();
  });

  it.each(["fix", "poll"])("explains the last guest leaving on a %s without suggesting a network problem", async via => {
    const source = await shareDuringGuidance();
    await tick(1050);
    room = snapshot("joined");
    room.session!.organizerUserId = "leo";
    room.session!.members[0] = { ...room.session!.members[0], status: "left", sharing: false };
    room.peers = [];
    if (via === "fix") {
      vi.mocked(updatePreviewSession)
        .mockRejectedValueOnce(new ControllerApiError({ status: 409, code: null, message: "", details: null }))
        .mockResolvedValueOnce(room);
      await fix();
    } else await refresh();
    await tick(10);
    expect(clearWatch).not.toHaveBeenCalled();
    expect(control("interrupted")?.textContent).toBe("You’re the only one here. Sharing is off.");
    expect(control("manage")?.textContent).toContain("Group sharing off");
    await tick(5100);
    expect(control("manage")?.textContent).toContain("Group · Sharing off");
    await click("manage");
    expect(control("disclosure")?.textContent).toContain("You’re the only one here. Sharing is off.");
    expect(control("disclosure")?.textContent).not.toMatch(/connected|changed|try again/i);
    expect(control("share")).toBeNull();
    expect(frame().contentWindow).toBe(source);
    expect(watchPosition).toHaveBeenCalledOnce();
  });

  it("announces interrupted sharing in the navigation bar without covering the site", async () => {
    const source = await shareDuringGuidance();
    vi.mocked(getPreviewSession).mockRejectedValueOnce(new Error("Invalid session response"));
    await refresh();
    const bar = container.querySelector("[data-testid=site-navigation-bar]")!;
    expect(control("manage")?.textContent).toContain("Group sharing off");
    expect(control("interrupted")?.closest("[role=status]")?.textContent).toContain("Open Group to share again");
    expect(bar.contains(control("interrupted"))).toBe(true);
    expect(document.querySelectorAll("[data-testid=preview-session-interrupted]")).toHaveLength(1);
    expect(clearWatch).not.toHaveBeenCalled();
    room = snapshot("joined");
    await tick(5100);
    expect(control("interrupted")).toBeNull();
    expect(control("manage")?.textContent).toContain("Sharing off");
    await click("manage");
    expect(control("disclosure")?.textContent).toContain("Share location with Nora");
    expect(frame().contentWindow).toBe(source);
  });

  it("explains an interrupted share after the connection recovers, without restarting GPS", async () => {
    await render();
    await click("share");
    await fix();
    vi.mocked(getPreviewSession).mockRejectedValueOnce(new Error("Invalid session response"));
    await refresh();
    expect(clearWatch).toHaveBeenCalledWith(12);
    await tick(2100);
    expect(control("interrupted")?.textContent).toContain("Open Group to share again");
    expect(control("manage")?.textContent).toContain("Group");
    expect(watchPosition).toHaveBeenCalledOnce();
    await click("manage");
    await click("share");
    expect(control("interrupted")).toBeNull();
    expect(watchPosition).toHaveBeenCalledTimes(2);
  });

  it("shows a reinvitation in place and closes the choice when the session ends", async () => {
    room = snapshot("invited");
    await render();
    const finish = holdNextAction();
    await click("decline");
    expect(control("responding")?.textContent).toBe("Declining invitation…");
    await finish(snapshot("declined"));
    expect(control("join")).toBeNull();
    room = snapshot("invited");
    await refresh();
    expect(isPreviewInvitationVisible(scope.conversationId, previewId)).toBe(true);
    expect(control("join")).not.toBeNull();
    room = { session: null, peers: [], shareId: null };
    await refresh();
    expect(control("dialog")).toBeNull();
    expect(control("ended")?.textContent).toContain("Group session ended");
    await tick(5500);
    expect(control("ended")).toBeNull();
    expect(watchPosition).not.toHaveBeenCalled();
  });
});
