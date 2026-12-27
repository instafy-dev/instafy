// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationPreviewContext } from "../../../../workspace/ConversationPreviewContext";
import { getPreviewSession, listPreviewSessions, updatePreviewSession, type PreviewSession } from "../../../../services/runtimeController/previewSessions";
import { PreviewSessionHost, PreviewSessionInvitations } from "../PreviewSessionInvitations";
import { SitePreviewCard } from "../SitePreviewCard";
import { SitePreviewPane } from "../SitePreviewPane";
import { resetFollowStoreForTests, setFollowAccount } from "../previewHost/followStore";
import { setLocationSitesAccount } from "../previewHost/locationSites";

const previewId = "11111111-1111-4111-8111-111111111111";
const preview = { previewId, port: 4173, title: "Morning  run" };
const generation = "a".repeat(64);
const url = "https://p-aaaaaaaaaaaaaaaaaaaaaaaaaa--11111111111141118111111111111111.preview.localhost/";
const scope = { projectId: "space", conversationId: "chat", userId: "leo" };
const guest = { userId: "nora", name: "Nora" };
const mock = vi.hoisted(() => ({ declared: true, viewerGeneration: "" }));
vi.mock("../../../../runtime/RuntimeStateProvider", () => ({ useOptionalRuntimeState: () => null }));
vi.mock("../../../../services/runtimeController/previews", async original => ({
  ...await original<typeof import("../../../../services/runtimeController/previews")>(),
  createSitePreviewViewer: async () => ({ viewerUrl: url, previewGeneration: mock.viewerGeneration }),
  getSitePreview: async () => ({ ...preview, status: "active", health: { listening: true, status: 200 }, path: "/",
    ...(mock.declared ? { sharedLocation: true, previewGeneration: generation } : {}) }),
  heartbeatSitePreviewViewer: async () => "live",
  revokeSitePreviewViewer: async () => {},
}));
vi.mock("../../../../services/runtimeController/previewFollow", async original => ({
  ...await original<typeof import("../../../../services/runtimeController/previewFollow")>(),
  getFollowState: async () => ({ presence: null, followers: [] }),
}));
vi.mock("../../../../services/runtimeController/previewSessions", () => ({
  getPreviewSession: vi.fn(), updatePreviewSession: vi.fn(), listPreviewSessions: vi.fn(), PREVIEW_SESSION_EVENT: "test-session",
}));

function invite(sessionId = "outing"): PreviewSession {
  return {
    sessionId, previewId, previewGeneration: generation, conversationId: "chat", previewTitle: "Morning run",
    organizerUserId: "nora", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    members: [{ ...guest, status: "joined", sharing: false }, { userId: "leo", name: "Leo", status: "invited", sharing: false }],
  };
}

function Chat({ candidates = [guest] }: { candidates?: typeof guest[] }) {
  const [shown, show] = useState(false);
  return <ConversationPreviewContext.Provider value={{ visiblePreviewId: shown ? previewId : null, openPreview: () => show(true) }}>
    <PreviewSessionHost {...scope} active={!shown} candidates={candidates} isPrivateChat>
      <SitePreviewCard preview={preview} projectId={scope.projectId} />
      <PreviewSessionInvitations />
      {shown && <SitePreviewPane {...scope} {...preview} visible sessionCandidates={candidates} isPrivateChat />}
      <button onClick={() => show(false)}>Back</button>
    </PreviewSessionHost>
  </ConversationPreviewContext.Provider>;
}

describe("one group action on the conversation card", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const control = (name: string) => container.querySelector<HTMLButtonElement>('[data-testid="preview-' + name + '"]');
  const tick = async (ms = 10) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  async function render(candidates?: typeof guest[]) {
    await act(async () => root.render(<QueryClientProvider client={client}><Chat candidates={candidates} /></QueryClientProvider>));
    await tick();
  }
  async function click(name: string) {
    expect(control(name), name).not.toBeNull();
    await act(async () => control(name)!.click());
    await tick();
  }
  async function handshake(supports = ["shared-location"]) {
    const source = container.querySelector("iframe")!.contentWindow;
    const data = { source: "site-kit", v: 1, type: "layout-ack", payload: { supports } };
    await act(async () => { window.dispatchEvent(new MessageEvent("message", { data, source, origin: new URL(url).origin })); });
    await tick();
  }
  const watch = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient();
    setFollowAccount("leo");
    setLocationSitesAccount("leo");
    Object.defineProperty(navigator, "geolocation", { value: { watchPosition: watch, clearWatch: vi.fn(), getCurrentPosition: vi.fn() }, configurable: true });
    mock.viewerGeneration = generation;
    mock.declared = true;
    vi.mocked(listPreviewSessions).mockResolvedValue([]);
    vi.mocked(getPreviewSession).mockResolvedValue({ session: null, peers: [], shareId: null });
    vi.mocked(updatePreviewSession).mockImplementation(async () => {
      const session = invite();
      session.members[1].status = "joined";
      return { session, peers: [], shareId: null };
    });
  });
  afterEach(async () => {
    expect(watch).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    Reflect.deleteProperty(navigator, "geolocation");
    resetFollowStoreForTests();
    setLocationSitesAccount(null);
    setFollowAccount(null);
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts once for the named private audience after the visible frame opts in", async () => {
    await render();
    expect(control("card-start")?.textContent).toContain("Start with Nora");
    await click("card-start");
    expect(updatePreviewSession).not.toHaveBeenCalled();
    await handshake([]);
    expect(updatePreviewSession).not.toHaveBeenCalled();
    await handshake();
    await handshake();
    expect(updatePreviewSession).toHaveBeenCalledOnce();
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({
      op: "invite", inviteeUserIds: ["nora"], conversationId: "chat", previewGeneration: generation,
    });
  });

  it("joins from the existing card and offers Share separately without a duplicate invitation", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private send: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
      observe() { this.send([{ isIntersecting: true, intersectionRatio: 1 }]); }
      disconnect() {}
    });
    vi.mocked(listPreviewSessions).mockResolvedValue([invite()]);
    vi.mocked(getPreviewSession).mockResolvedValue({ session: invite(), peers: [], shareId: null });
    await render();
    expect(control("card-group")?.textContent).toContain("Nora invited you");
    expect(control("session-card")).toBeNull();
    expect(control("card-start")).toBeNull();
    await click("card-join");
    await handshake();
    expect(updatePreviewSession).toHaveBeenCalledOnce();
    expect(vi.mocked(updatePreviewSession).mock.lastCall?.[2]).toEqual({ op: "join", sessionId: "outing" });
    expect(document.querySelector('[data-testid="preview-session-share"]')).not.toBeNull();
  });

  it("retains the fallback when the viewport cannot be observed", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    vi.mocked(listPreviewSessions).mockResolvedValue([invite()]);
    await render();
    expect(control("session-card")).not.toBeNull();
    expect(control("card-start")).toBeNull();
  });

  it("keeps the fallback reachable only while the Join action is off screen", async () => {
    vi.mocked(listPreviewSessions).mockResolvedValue([invite()]);
    let send!: (ratio: number) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        send = ratio => callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]);
      }
      observe() {}
      disconnect() {}
    });
    await render();
    await click("session-later");
    for (const ratio of [0, 0.1, 0.8, 1, 0]) {
      await act(async () => send(ratio));
      expect(Boolean(control("session-card"))).toBe(ratio < 0.5);
    }
    expect(control("session-card")?.dataset.state).toBe("later");
    await click("session-open");
    await handshake();
    expect(updatePreviewSession).not.toHaveBeenCalled();
  });

  it("drops the request when the app is backgrounded during load", async () => {
    await render();
    await click("card-start");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    } finally {
      hidden.mockRestore();
    }
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await handshake();
    expect(updatePreviewSession).not.toHaveBeenCalled();
  });

  it("leaves ordinary cards alone and never joins from an ordinary open", async () => {
    mock.declared = false;
    await render();
    expect(control("card-start")).toBeNull();
    vi.mocked(getPreviewSession).mockResolvedValue({ session: invite(), peers: [], shareId: null });
    await click("ready-open");
    await handshake();
    expect(updatePreviewSession).not.toHaveBeenCalled();
  });

  it.each(["changed site", "guest lost access", "back", "timeout", "new invitation", "network failure"])(
    "does not carry a request across %s", async reason => {
      const joining = reason === "new invitation";
      if (joining) {
        vi.mocked(listPreviewSessions).mockResolvedValue([invite()]);
        vi.mocked(getPreviewSession).mockResolvedValue({ session: invite("other"), peers: [], shareId: null });
      }
      if (reason === "changed site") mock.viewerGeneration = "b".repeat(64);
      if (reason === "network failure") vi.mocked(getPreviewSession).mockRejectedValueOnce(new TypeError("Offline"));
      await render();
      await click(joining ? "card-join" : "card-start");
      if (reason === "guest lost access") await render([]);
      if (reason === "back") {
        await act(async () => { Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Back")!.click(); });
        await tick();
        await click("ready-open");
      }
      if (reason === "timeout") await tick(21_000);
      await handshake();
      await tick(2000);
      expect(updatePreviewSession).not.toHaveBeenCalled();
    });
});
