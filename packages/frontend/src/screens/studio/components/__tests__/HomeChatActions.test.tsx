// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { invalidateAccountNavigation } from "../../../../navigation/accountNavigation";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionNamesKey } from "../ConnectedSpaceName";
import { HomeChatActions } from "../HomeChatActions";

const mocks = vi.hoisted(() => ({
  userId: "", selected: true, controllerAllowed: true,
  listResult: vi.fn(), onOpen: vi.fn(), unavailable: vi.fn(), showStatus: vi.fn(), fetch: vi.fn(),
}));
vi.mock("../../../../providers/AuthProvider", () => ({
  useAuth: () => ({ user: { id: mocks.userId }, session: { user: { id: mocks.userId }, access_token: "account-token" } }),
}));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => mocks }));
vi.mock("../../../../auth/session", () => ({
  isCurrentAccountSelected: () => mocks.selected, accountSwitchingAvailable: true,
  currentAccountSlot: "default", isAccountSignedIn: ({ userId }: { userId: string }) => userId === mocks.userId,
}));
vi.mock("../../../../services/runtimeController/core", () => ({
  isAccountSwitchingAllowed: () => mocks.controllerAllowed,
  resolveControllerRequestContext: async (accessToken: string) => ({ accessToken, baseUrl: "https://controller.test" }),
}));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { projects: { listResult: mocks.listResult } },
}));

const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const host = "20000000-0000-4000-8000-000000000001";
const target = "20000000-0000-4000-8000-000000000002";
const conversationId = "30000000-0000-4000-8000-000000000001";
const home = { userId: owner, projectId: host, conversationId };
const connection = { id: "40000000-0000-4000-8000-000000000001", targetProjectId: target, targetName: "Design", includeReviews: true };
const controller = "https://controller.test";
const hostConnections = `${controller}/projects/${host}/connections`;
const reply = (value: unknown) => mocks.fetch.mockResolvedValueOnce(Response.json(value));
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) => { await act(async () => byId(id)!.click()); };
const option = (value: string) => document.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);

describe("Private Home chat and connected spaces", () => {
  let root: Root;
  let client: QueryClient;
  const render = async (direct = false, onCancelSetup?: () => void) => {
    const entry = <HomeChatActions activeProjectId={host} onOpen={mocks.onOpen}
      shortcut={direct ? { cancel: onCancelSetup ?? vi.fn(), unavailable: mocks.unavailable } : undefined} />;
    await act(async () => root.render(<QueryClientProvider client={client}>{direct ? <StrictMode>{entry}</StrictMode> : entry}</QueryClientProvider>));
  };
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.userId = owner;
    mocks.selected = true;
    mocks.controllerAllowed = true;
    const project = { projectId: host, ownerUserId: owner, projectName: "Planning", status: "active", projectType: "customer" };
    mocks.listResult.mockResolvedValue({ status: "success", projects: [
      project,
      { ...project, projectId: target, projectName: "Design" },
      { ...project, projectId: crypto.randomUUID(), projectName: "Member", ownerUserId: other },
      { ...project, projectId: crypto.randomUUID(), projectName: "Sandbox", projectType: "sandbox" },
      { ...project, projectId: crypto.randomUUID(), projectName: "Archive", status: "archived" },
    ] });
    client = new QueryClient();
    root = createRoot(document.body.appendChild(document.createElement("div")));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("opens the account's verified Home in one read without mounting Activity", async () => {
    reply({ home });
    await render(true);
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(`${controller}/me/home`, expect.objectContaining({ method: "GET" }));
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
    expect(mocks.listResult).not.toHaveBeenCalled();
    expect(mocks.unavailable).not.toHaveBeenCalled();
  });

  it("offers setup immediately for a missing shortcut and lets the user leave without creating anything", async () => {
    const cancel = vi.fn();
    reply({ home: null });
    reply({ connections: [] });
    await render(true, cancel);
    expect(byId("home-create-chat")).toBeTruthy();
    expect(mocks.unavailable).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.fetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("does not silently switch spaces if another tab sets up Home first", async () => {
    const cancel = vi.fn();
    reply({ home: null });
    reply({ connections: [] });
    await render(true, cancel);
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    reply({ home: { ...home, projectId: target } });
    await click("home-create-chat");
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.showStatus).toHaveBeenCalledOnce();
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("does not redirect a newer navigation when the saved chat arrives late", async () => {
    let finish!: (value: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    await render(true);
    invalidateAccountNavigation();
    await act(async () => finish(Response.json({ home })));
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(byId("home-create-chat")).toBeNull();
  });

  it("leaves Activity available on an older controller without creating a chat", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await render(true);
    expect(mocks.unavailable).toHaveBeenCalledOnce();
    expect(byId("home-open-chat")).toBeNull();
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("only creates Home on request, with a separate explicit permission for scheduled reviews", async () => {
    reply({ home: null });
    await render();
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(`${controller}/me/home`, expect.objectContaining({ method: "GET" }));
    expect(mocks.listResult).not.toHaveBeenCalled();
    reply({ connections: [] });
    await click("home-open-chat");
    expect(byId("home-space-select")?.dataset.value).toBe(host);
    await click("space-target-select");
    expect([...document.querySelectorAll('[role="option"]')].map(item => item.textContent))
      .toEqual(["Choose a space", "Design · Personal"]);
    await act(async () => option(target)!.click());
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    expect(byId("home-create-chat")).toBeNull();
    await act(async () => checkbox.click());
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    reply(connection);
    await click("space-connect");
    expect(mocks.fetch).toHaveBeenLastCalledWith(hostConnections, expect.objectContaining({
      method: "POST", body: JSON.stringify({ targetProjectId: target, includeReviews: true }),
    }));
    expect(document.body.textContent).toContain("Private chats and space reviews");
    reply(home);
    await click("home-create-chat");
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/me/home`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ userId: owner, projectId: host }),
      headers: expect.objectContaining({ authorization: "Bearer account-token" }),
    }));
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
  });

  it("switches the managed space without moving Home, revokes exactly the listed grant and clears review consent", async () => {
    reply({ home });
    reply({ connections: [connection] });
    await render();
    await click("home-manage-spaces");
    client.setQueryData(connectionNamesKey(owner, host), { [target]: "Design" });
    client.setQueryData(connectionNamesKey(other, host), { [target]: "Other account" });
    reply({ revoked: true });
    await click("space-disconnect");
    expect(client.getQueryData(connectionNamesKey(owner, host))).toBeUndefined();
    expect(client.getQueryData(connectionNamesKey(other, host))).toEqual({ [target]: "Other account" });
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${hostConnections}/${connection.id}`, expect.objectContaining({ method: "DELETE" }));
    await click("space-target-select");
    await act(async () => option(target)!.click());
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await click("home-space-select");
    reply({ connections: [] });
    await act(async () => option(target)!.click());
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/projects/${target}/connections`, expect.objectContaining({ method: "GET" }));
    expect(byId("space-connect")).toBeNull();
    await click("space-target-select");
    await act(async () => option(host)!.click());
    expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    reply({ ...connection, targetProjectId: host, includeReviews: false });
    await click("space-connect");
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/projects/${target}/connections`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ targetProjectId: host, includeReviews: false }),
    }));
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("reopens directly, using the chat confirmed on click", async () => {
    const next = crypto.randomUUID();
    reply({ home });
    reply({ ...home, conversationId: next });
    await render();
    await click("home-open-chat");
    expect(mocks.listResult).not.toHaveBeenCalled();
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, next);
  });

  it("discards a late open on account change and keeps older controllers quiet", async () => {
    reply({ home });
    let finish!: (value: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    await render();
    await click("home-open-chat");
    mocks.userId = other;
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await render();
    await act(async () => finish(Response.json(home)));
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(mocks.showStatus).not.toHaveBeenCalled();
    expect(byId("home-open-chat")).toBeNull();
    expect(byId("home-manage-spaces")).toBeNull();
  });

  it("rejects a Home response for another account or space, then reloads the account binding", async () => {
    reply({ home });
    reply({ ...home, projectId: target });
    reply({ home: null });
    await render();
    await click("home-open-chat");
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalledOnce();
    reply({ connections: [] });
    await click("home-open-chat");
    expect(byId("home-space-select")).toBeTruthy();
    mocks.userId = other;
    reply({ home });
    await render();
    expect(byId("home-open-chat")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("does not use a custom binding or a login that has already been switched out", async () => {
    mocks.controllerAllowed = false;
    await render();
    mocks.controllerAllowed = true;
    mocks.selected = false;
    await render();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
