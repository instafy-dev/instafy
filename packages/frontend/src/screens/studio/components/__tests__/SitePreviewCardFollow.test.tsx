// @vitest-environment jsdom
// Octo posts a "Ready to preview" card each time a run opens a site, so a conversation can hold several for one site.
// Only the latest posted card is drawn in full; an earlier one is a line that points to it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerSitePreview } from "../../../../services/runtimeController/previews";
import { ConversationPreviewContext, type ConversationPreviewOpener } from "../../../../workspace/ConversationPreviewContext";
import { SitePreviewCard, shareSitePreviewRecord } from "../SitePreviewCard";
import { applyFollowPresenceEvent, followEntry, publishFollowRole, refreshFollowPresence, resetFollowStoreForTests, setFollowAccount, setFollowPresence } from "../previewHost/followStore";
import { sitePreviewKey } from "../useSitePreviewWake";

const SITE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const kim = { id: "u-kim", name: "Kim", avatarUrl: null };
const mocks = vi.hoisted(() => ({ getSitePreview: vi.fn(), getFollowState: vi.fn() }));
vi.mock("../../../../services/runtimeController/previews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../services/runtimeController/previews")>()),
  getSitePreview: mocks.getSitePreview,
}));
vi.mock("../../../../services/runtimeController/previewFollow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../services/runtimeController/previewFollow")>()),
  getFollowState: mocks.getFollowState,
}));
vi.mock("../../../../runtime/RuntimeStateProvider", () => ({ useOptionalRuntimeState: () => ({ tunnelGrants: {}, runtimeStatuses: [] }) }));

function record(previewId: string, overrides: Partial<ControllerSitePreview> = {}): ControllerSitePreview {
  return {
    previewId, title: "Hello", port: 4173, path: "/", runtimeId: "runtime-1", status: "active",
    health: { listening: true, status: 200 }, messageId: null, createdAt: null, visibility: "private", ...overrides,
  };
}

type Card = { projectId?: string; previewId: string; messageKey: string; postedAt: number };

describe("SitePreviewCard health and Follow", () => {
  let root: Root;
  let container: HTMLDivElement;
  let opener: ConversationPreviewOpener;
  async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); }
  const first = { previewId: SITE, messageKey: "card-1", postedAt: 1_000 };
  const last = { previewId: SITE, messageKey: "card-2", postedAt: 2_000 };
  async function render(cards: Card[] = [first]) {
    await act(async () => root.render(
      <ConversationPreviewContext.Provider value={opener}>
        {cards.map((card, index) => (
          <div key={`${card.messageKey}-${index}`} data-card={card.messageKey}>
            <SitePreviewCard preview={{ previewId: card.previewId, title: "Hello", port: 4173 }} projectId={card.projectId ?? "project-1"} postedAt={card.postedAt} messageKey={card.messageKey} />
          </div>
        ))}
      </ConversationPreviewContext.Provider>,
    ));
    await flush();
  }
  const q = (selector: string) => container.querySelector<HTMLElement>(selector);
  const full = (key: string) => container.querySelector(`[data-card="${key}"] [data-testid=preview-ready-card]`);
  const earlier = (key: string) => container.querySelector(`[data-card="${key}"] [data-testid=preview-ready-earlier]`);

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
    mocks.getSitePreview.mockReset().mockImplementation(async (_project: string, previewId: string) => record(previewId));
    mocks.getFollowState.mockReset().mockResolvedValue({ presence: null, followers: [] });
    opener = { openPreview: vi.fn(), visiblePreviewId: null };
    resetFollowStoreForTests();
    setFollowAccount("u-lena");
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("draws only the latest card for a site in full, by when it was posted, not by when it appeared", async () => {
    // The later card first: history loaded upwards mounts the earlier card last.
    await render([last, first]);
    expect(mocks.getFollowState).toHaveBeenCalledOnce();
    expect(full("card-2")).not.toBeNull();
    expect(full("card-1")).toBeNull();
    expect(earlier("card-1")!.textContent).toBe("Hello · opened again further down");
    expect(container.querySelectorAll("[data-testid=preview-ready-card]")).toHaveLength(1);
  });

  it("draws the earlier card in full again when the latest one is gone", async () => {
    await render([first, last]);
    expect(full("card-1")).toBeNull();
    await render([first]);
    expect(full("card-1")).not.toBeNull();
    expect(earlier("card-1")).toBeNull();
  });

  it("keeps a pending health check when the first card leaves before it answers", async () => {
    const initial = Promise.withResolvers<ControllerSitePreview>();
    mocks.getSitePreview.mockReturnValueOnce(initial.promise);
    await render([first, last]);
    expect(mocks.getSitePreview).toHaveBeenCalledOnce();
    await render([{ previewId: OTHER, messageKey: "other", postedAt: 500 }, last]);
    expect(mocks.getSitePreview.mock.calls[0][2].aborted).toBe(false);
    await act(async () => initial.resolve(record(SITE)));
    expect(full("card-2")!.querySelector<HTMLElement>("[data-testid=preview-ready-status]")?.dataset.state).toBe("live");
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(2);
  });

  it("keeps a pane answer and card election in their own project", async () => {
    const pending = Promise.withResolvers<ControllerSitePreview>();
    mocks.getSitePreview.mockReturnValue(pending.promise);
    await render([
      first,
      { ...last, projectId: "another" },
    ]);
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(2);
    await act(async () => shareSitePreviewRecord(sitePreviewKey("project-1", SITE), { preview: record(SITE) }));
    await act(async () => pending.resolve({ ...record(SITE), status: "revoked" }));
    const states = container.querySelectorAll<HTMLElement>("[data-testid=preview-ready-status]");
    expect([...states].map(el => el.dataset.state)).toEqual(["live", "stopped"]);
  });

  it("keeps a card for each other site, and a message drawn twice (chat and run thread) is one card", async () => {
    await render([
      first,
      { previewId: OTHER, messageKey: "card-9", postedAt: 500 },
      first,
    ]);
    expect(mocks.getSitePreview).toHaveBeenCalledTimes(2);
    expect(mocks.getFollowState).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll("[data-testid=preview-ready-card]")).toHaveLength(3);
    expect(container.querySelector("[data-testid=preview-ready-earlier]")).toBeNull();
  });

  it("opens a live site already following and forgets its presenter and request on account change", async () => {
    mocks.getFollowState.mockResolvedValue({ presence: { presentationId: "pres-kim", presenter: kim, state: "live", followers: 2 }, followers: [] });
    await render();
    expect(mocks.getFollowState).toHaveBeenCalledOnce();
    expect(q("[data-testid=preview-ready-follow-line]")!.textContent).toBe("Kim is presenting · 2 watching");
    expect(q("[data-testid=preview-ready-follow]")!.textContent).toBe("Follow Kim");
    await act(async () => q("[data-testid=preview-ready-follow]")!.click());
    await flush();
    expect(followEntry(SITE).followRequested).toBe(true);
    expect(opener.openPreview).toHaveBeenCalledExactlyOnceWith({ previewId: SITE, title: "Hello" });
    mocks.getFollowState.mockRejectedValueOnce(new Error("not connected"));
    await act(async () => setFollowAccount("u-next"));
    expect(followEntry(SITE)).toMatchObject({ presence: null, followRequested: false });
    expect(q("[data-testid=preview-ready-follow]")).toBeNull();
  });

  it("keeps a newer event over a slow lookup and catches a missed stop on reconnect", async () => {
    const initial = Promise.withResolvers<unknown>();
    mocks.getFollowState.mockReturnValueOnce(initial.promise);
    await render();
    await act(async () => applyFollowPresenceEvent(SITE, "pres-kim", { presentationId: "pres-kim", presenter: kim, state: "away", followers: 0 }));
    await act(async () => initial.resolve({ presence: null, followers: [] }));
    expect(q("[data-testid=preview-ready-follow-line]")!.textContent).toBe("Kim is away");
    const reconnect = (projectId: string) => window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected", { detail: { projectId } }));
    reconnect("another-project");
    expect(mocks.getFollowState).toHaveBeenCalledOnce();
    await act(async () => { reconnect("project-1"); });
    expect(mocks.getFollowState).toHaveBeenCalledTimes(2);
    expect(q("[data-testid=preview-ready-follow]")).toBeNull();
  });

  it.each(["aborted", "empty"])("keeps the card's lookup unless a later pane lookup answers (%s)", async outcome => {
    const initial = Promise.withResolvers<unknown>();
    mocks.getFollowState.mockReturnValueOnce(initial.promise);
    await render();
    const pane = new AbortController();
    await act(async () => {
      const reading = refreshFollowPresence("project-1", SITE, pane.signal);
      if (outcome === "aborted") pane.abort();
      await reading;
      initial.resolve({ presence: { presentationId: "pres-kim", presenter: kim, state: "live", followers: 0 }, followers: [] });
    });
    expect(q("[data-testid=preview-ready-follow]")?.textContent).toBe(outcome === "aborted" ? "Follow Kim" : undefined);
  });

  it.each(["stop", "empty roster"])("ignores a delayed first lookup after a newer %s", async change => {
    const initial = Promise.withResolvers<unknown>();
    mocks.getFollowState.mockReturnValueOnce(initial.promise);
    await render();
    await act(async () => {
      if (change === "stop") applyFollowPresenceEvent(SITE, "pres-kim", null);
      else setFollowPresence(SITE, null);
    });
    await act(async () => initial.resolve({
      presence: { presentationId: "pres-kim", presenter: kim, state: "live", followers: 0 }, followers: [],
    }));
    expect(q("[data-testid=preview-ready-follow-line]")).toBeNull();
  });

  it("never offers Follow for the person's own presentation or while this device already follows", async () => {
    await render();
    await act(async () => applyFollowPresenceEvent(SITE, "pres-me", { presentationId: "pres-me", presenter: { id: "u-lena", name: "Lena" }, state: "live", followers: 1 }));
    expect(q("[data-testid=preview-ready-follow-line]")!.textContent).toBe("You're presenting on another screen · 1 watching");
    expect(q("[data-testid=preview-ready-follow]")).toBeNull();
    await act(async () => applyFollowPresenceEvent(SITE, "pres-kim", { presentationId: "pres-kim", presenter: kim, state: "live", followers: 1 }));
    await act(async () => publishFollowRole(SITE, "following"));
    expect(q("[data-testid=preview-ready-follow]")).toBeNull();
  });

  it("offers nothing to follow on a site that stopped", async () => {
    mocks.getSitePreview.mockResolvedValue(record(SITE, { status: "revoked", health: null }));
    await render();
    await act(async () => applyFollowPresenceEvent(SITE, "pres-kim", { presentationId: "pres-kim", presenter: kim, state: "live", followers: 0 }));
    expect(q("[data-testid=preview-ready-status]")!.dataset.state).toBe("stopped");
    expect(q("[data-testid=preview-ready-follow-line]")).toBeNull();
    expect(q("[data-testid=preview-ready-follow]")).toBeNull();
  });
});
