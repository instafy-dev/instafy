// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationPreviewContext } from "../../../../workspace/ConversationPreviewContext";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import { SITE_PREVIEWS_UNAVAILABLE_CODE, SITE_PREVIEW_ROUTES_MISSING_CODE } from "../../../../services/runtimeController/previews";
import { PREVIEW_SESSION_EVENT, type PreviewSession, type PreviewSessionMember } from "../../../../services/runtimeController/previewSessions";
import { PreviewSessionHost, PreviewSessionInvitations } from "../PreviewSessionInvitations";

const list = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/runtimeController/previewSessions", () => ({
  listPreviewSessions: list, PREVIEW_SESSION_EVENT: "instafy:preview-session",
}));

function session(status: PreviewSessionMember["status"] = "invited"): PreviewSession {
  return {
    sessionId: "session", previewId: "preview", previewGeneration: "a".repeat(64), conversationId: "chat", previewTitle: "Innsbruck",
    organizerUserId: "mia", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    members: [
      { userId: "mia", name: "Mia", status: "joined", sharing: false },
      { userId: "leo", name: "Leo", status, sharing: false },
    ],
  };
}

describe("session invitations in the current conversation", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  const openPreview = vi.fn();
  const control = (name: string) => container.querySelector<HTMLButtonElement>(`[data-testid=preview-session-${name}]`);
  const state = () => control("card")?.dataset.state;
  const notify = (conversationId: string) => {
    window.dispatchEvent(new CustomEvent(PREVIEW_SESSION_EVENT, { detail: { conversationId, projectId: "space", previewId: "preview" } }));
  };
  async function render(active = true, userId = "leo", visiblePreviewId: string | null = null) {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <ConversationPreviewContext.Provider value={{ openPreview, visiblePreviewId }}>
          <PreviewSessionHost active={active} projectId="space" userId={userId} conversationId="chat"
            candidates={[]} isPrivateChat>
            <PreviewSessionInvitations />
          </PreviewSessionHost>
        </ConversationPreviewContext.Provider>
      </QueryClientProvider>,
    ));
    await flush();
  }
  async function flush() {
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient();
    openPreview.mockReset();
    list.mockReset().mockResolvedValue([session()]);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    client.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lets a long invitation title wrap until Later and preserves the full accessible name", async () => {
    const previewTitle = "Community meetup at the park entrance";
    list.mockResolvedValue([{ ...session(), previewTitle }]);
    await render();
    const title = () => control("card")?.querySelector("[role=status] [title]");
    expect(title()?.classList.contains("line-clamp-2")).toBe(true);
    await act(async () => control("later")?.click());
    expect(title()?.classList.contains("truncate")).toBe(true);
    expect(control("open")?.getAttribute("aria-label")).toContain(previewTitle);
  });

  it("rechecks an already open chat after a matching push without opening the site or joining", async () => {
    list.mockResolvedValueOnce([]);
    await render();
    const received = (userId: string, conversationId: string) => window.dispatchEvent(new CustomEvent("instafy:notification-received",
      { detail: { userId, conversationId, projectId: "space" } }));
    received("other", "chat");
    received("leo", "other");
    await flush();
    expect(list).toHaveBeenCalledOnce();
    received("leo", "chat");
    await flush();
    expect(state()).toBe("invited");
    expect(openPreview).not.toHaveBeenCalled();
  });

  it("uses the targeted signal to refresh an idle chat and keeps Open after Later", async () => {
    list.mockResolvedValueOnce([]);
    await render();
    expect(state()).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    notify("another-chat");
    await flush();
    expect(list).toHaveBeenCalledOnce();
    list.mockResolvedValue([session()]);
    notify("chat");
    await flush();
    expect(state()).toBe("invited");
    expect(container.textContent).toContain("Mia invited you");
    expect(openPreview).not.toHaveBeenCalled();
    await act(async () => control("later")!.click());
    expect(state()).toBe("later");
    expect(control("later")).toBeNull();
    expect(control("open")!.getAttribute("aria-label")).toContain("View invite");
    await act(async () => control("open")!.click());
    expect(openPreview).toHaveBeenCalledWith({ previewId: "preview", title: "Innsbruck" });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each([SITE_PREVIEWS_UNAVAILABLE_CODE, SITE_PREVIEW_ROUTES_MISSING_CODE])("does not keep calling a controller with %s", async code => {
    list.mockRejectedValue(new ControllerApiError({
      status: code === SITE_PREVIEWS_UNAVAILABLE_CODE ? 503 : 404, code, message: "Unavailable", details: null,
    }));
    await render();
    window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected"));
    await flush();
    await render(false);
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(list).toHaveBeenCalledOnce();
    expect(state()).toBeUndefined();
  });

  it("recovers a supported conversation after a transient broker failure", async () => {
    list.mockResolvedValueOnce([]);
    await render();
    list.mockRejectedValueOnce(new ControllerApiError({
      status: 503, code: SITE_PREVIEWS_UNAVAILABLE_CODE, message: "Unavailable", details: null,
    }));
    notify("chat");
    await flush();
    expect(state()).toBeUndefined();
    window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected"));
    await flush();
    expect(list).toHaveBeenCalledTimes(3);
    expect(state()).toBe("invited");
  });

  it("shows a host who joined when the original card is offscreen and keeps larger groups compact", async () => {
    await render(true, "mia");
    const description = () => control("card")?.querySelector("[role=status]")?.textContent;
    expect(description()).toContain("Waiting for others");
    expect(description()).not.toContain("Leo");
    const group = session("joined");
    list.mockResolvedValue([group]);
    notify("chat");
    await flush();
    expect(description()).toContain("2 in group · Leo");
    expect(control("open")!.getAttribute("aria-label")).toContain("2 in group · Leo");
    const guests: PreviewSessionMember[] = [
      { userId: "sam", name: "Sam", status: "joined", sharing: false },
      { userId: "ali", name: "Ali", status: "joined", sharing: false },
    ];
    list.mockResolvedValue([{ ...group, members: [...group.members, ...guests] }]);
    notify("chat");
    await flush();
    expect(description()).toContain("4 in group");
    expect(description()).not.toContain("Leo");
    list.mockResolvedValue([session("left")]);
    notify("chat");
    await flush();
    expect(description()).toContain("Waiting for others");
    expect(openPreview).not.toHaveBeenCalled();
  });

  it("offers a joined session on return and hides it on access loss", async () => {
    list.mockResolvedValue([session("joined")]);
    await render(false);
    expect(list).not.toHaveBeenCalled();
    await render();
    expect(state()).toBe("joined");
    expect(container.textContent).toContain("2 in group · Mia");
    expect(control("later")).toBeNull();
    list.mockRejectedValue(new Error("Access denied"));
    window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected"));
    await flush();
    expect(state()).toBeUndefined();
    expect(container.textContent).toBe("");
  });

  it("hides invitations from nonmembers and never duplicates the visible preview", async () => {
    await render(true, "someone-else");
    expect(control("card")).toBeNull();
    await render(true, "leo", "preview");
    expect(control("card")).toBeNull();
    await render();
    expect(state()).toBe("invited");
  });

  it("stops polling after leaving but still accepts a new invitation", async () => {
    list.mockResolvedValueOnce([session("left")]);
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
    expect(list).toHaveBeenCalledOnce();
    expect(state()).toBeUndefined();
    notify("chat");
    await flush();
    expect(state()).toBe("invited");
  });

  it("removes declined, departed, expired and ended sessions", async () => {
    await render();
    expect(state()).toBe("invited");
    list.mockResolvedValue([session("declined")]);
    notify("chat");
    await flush();
    expect(state()).toBeUndefined();
    list.mockResolvedValue([session("left")]);
    notify("chat");
    await flush();
    expect(state()).toBeUndefined();
    list.mockResolvedValue([{ ...session(), expiresAt: new Date(Date.now() - 10_000).toISOString() }]);
    notify("chat");
    await flush();
    expect(state()).toBeUndefined();
    list.mockResolvedValue([]);
    notify("chat");
    await flush();
    expect(control("card")).toBeNull();
  });
});
