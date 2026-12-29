// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { invalidateAccountNavigation } from "../../../../navigation/accountNavigation";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionNamesKey } from "../ConnectedSpaceName";
import { HomeChatActions, ManageSpaceConnections } from "../HomeChatActions";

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
vi.mock("../../../../services/runtimeController/core", async original => ({
  ...await original<typeof import("../../../../services/runtimeController/core")>(),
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
const home = { userId: owner, projectId: host, conversationId, isPersonalHome: true };
const legacy = { userId: owner, projectId: target, conversationId, isPersonalHome: false };
const empty = { home: null, personalSpace: true };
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
  const render = async (direct = false, onCancelSetup?: () => void, allowCreate = true) => {
    const entry = <HomeChatActions activeProjectId={host} onOpen={mocks.onOpen}
      shortcut={direct ? { allowCreate, cancel: onCancelSetup ?? vi.fn(), unavailable: mocks.unavailable } : undefined} />;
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
      { ...project, projectName: "Home", isPersonalHome: true },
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
    reply({ home, personalSpace: true });
    await render(true);
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(`${controller}/me/home`, expect.objectContaining({ method: "GET" }));
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
    expect(mocks.listResult).not.toHaveBeenCalled();
    expect(mocks.unavailable).not.toHaveBeenCalled();
  });

  it("creates a dedicated Home on first press without choosing an existing space or granting access", async () => {
    reply(empty);
    reply(home);
    await render(true);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/me/home`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ userId: owner }),
      headers: expect.objectContaining({ authorization: "Bearer account-token" }),
    }));
    expect(mocks.listResult).not.toHaveBeenCalled();
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("asks before using the last organization slot and retries only on confirmation", async () => {
    reply(empty);
    mocks.fetch.mockResolvedValueOnce(Response.json({ code: "home_last_organization_slot", message: "Home would use the last organization slot" }, { status: 409 }));
    await render(true);
    expect(document.body.textContent).toContain("last organization slot");
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(mocks.unavailable).not.toHaveBeenCalled();
    reply(home);
    await click("home-create-chat");
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/me/home`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ userId: owner, confirmLastSlot: true }),
    }));
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
  });

  it("does not create Home when visiting a bookmark without a saved chat", async () => {
    const cancel = vi.fn();
    reply(empty);
    await render(true, cancel, false);
    expect(byId("home-create-chat")).toBeTruthy();
    expect(byId("home-open-previous")).toBeNull();
    expect(byId("home-space-select")).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("leaves a previous host and its permissions alone when opening the old chat", async () => {
    reply({ home: legacy, personalSpace: true });
    await render(true);
    expect(document.body.textContent).toContain("original space");
    expect(mocks.onOpen).not.toHaveBeenCalled();
    await click("home-open-previous");
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(target, conversationId);
    expect(byId("home-create-chat")).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("asks the controller for a new personal Home only after explicit confirmation", async () => {
    reply({ home: legacy, personalSpace: true });
    const next = crypto.randomUUID();
    await render(true);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    reply({ ...home, conversationId: next });
    await click("home-create-chat");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/me/home`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ userId: owner }),
    }));
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, next);
    expect(byId("home-open-previous")).toBeNull();
  });

  it("updates Activity immediately after creation without carrying over the previous space", async () => {
    reply({ home: legacy, personalSpace: true });
    await render();
    reply({ home: legacy, personalSpace: true });
    await click("home-open-chat");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(byId("home-space-select")).toBeNull();
    reply(home);
    await click("home-create-chat");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
    reply({ connections: [] });
    await click("home-manage-spaces");
    expect(mocks.fetch).toHaveBeenLastCalledWith(hostConnections, expect.objectContaining({ method: "GET" }));
    expect(byId("home-open-previous")).toBeNull();
  });

  it.each(["organization_limit_reached", "access_denied"])("explains provisioning failures safely (%s)", async code => {
    reply(empty);
    mocks.fetch.mockResolvedValueOnce(Response.json({
      code, message: "private details", details: { userId: other },
    }, { status: 403 }));
    await render(true);
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(
      code === "organization_limit_reached" ? expect.stringMatching(/organization limit.*administrator/) : expect.stringContaining("try again"),
      "error", expect.any(Number),
    );
    expect(JSON.stringify(mocks.showStatus.mock.calls)).not.toContain("private details");
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(mocks.unavailable).toHaveBeenCalledOnce();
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
    expect(mocks.showStatus).not.toHaveBeenCalled();
    expect(byId("home-open-chat")).toBeNull();
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("can resume a saved shortcut on an older controller without a provisioning request", async () => {
    reply({ home: { userId: owner, projectId: target, conversationId } });
    await render(true);
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(target, conversationId);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(byId("home-create-chat")).toBeNull();
  });

  it("leaves Activity available on an older controller that has no saved shortcut", async () => {
    reply({ home: null });
    await render(true);
    expect(mocks.unavailable).toHaveBeenCalledOnce();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("never creates a space when visiting Activity and rechecks on an explicit press", async () => {
    reply(empty);
    await render();
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(`${controller}/me/home`, expect.objectContaining({ method: "GET" }));
    expect(mocks.listResult).not.toHaveBeenCalled();
    reply(empty);
    reply(home);
    await click("home-open-chat");
    expect(mocks.fetch).toHaveBeenLastCalledWith(`${controller}/me/home`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ userId: owner }),
    }));
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, conversationId);
  });

  it("allows explicit connections from personal Home with separate consent for scheduled reviews", async () => {
    reply({ connections: [] });
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ManageSpaceConnections projectId={host} onClose={vi.fn()} />
    </QueryClientProvider>));
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(hostConnections, expect.objectContaining({ method: "GET" }));
    expect(byId("home-space-select")?.textContent).toContain("Personal Home");
    await click("space-target-select");
    expect([...document.querySelectorAll('[role="option"]')].map(item => item.textContent))
      .toEqual(["Choose a space", "Design · Personal"]);
    await act(async () => option(target)!.click());
    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    await act(async () => checkbox.click());
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    reply(connection);
    await click("space-connect");
    expect(mocks.fetch).toHaveBeenLastCalledWith(hostConnections, expect.objectContaining({
      method: "POST", body: JSON.stringify({ targetProjectId: target, includeReviews: true }),
    }));
    expect(document.body.textContent).toContain("Included in space reviews");
  });

  it("does not substitute a different space after losing permission to manage the open space", async () => {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ManageSpaceConnections projectId={crypto.randomUUID()} onClose={vi.fn()} />
    </QueryClientProvider>));
    expect(document.body.textContent).toContain("no longer manage connections");
    expect(byId("home-space-select")).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("switches the managed space without moving Home, revokes exactly the listed grant and clears review consent", async () => {
    reply({ home, personalSpace: true });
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
    expect(document.body.textContent).toContain("Excluded from space reviews");
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it("reopens directly, using the chat confirmed on click", async () => {
    const next = crypto.randomUUID();
    reply({ home, personalSpace: true });
    reply({ home: { ...home, conversationId: next }, personalSpace: true });
    await render();
    await click("home-open-chat");
    expect(mocks.listResult).not.toHaveBeenCalled();
    expect(mocks.onOpen).toHaveBeenCalledExactlyOnceWith(host, next);
  });

  it("discards a late open on account change and keeps older controllers quiet", async () => {
    reply({ home, personalSpace: true });
    let finish!: (value: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    await render();
    await click("home-open-chat");
    mocks.userId = other;
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await render();
    await act(async () => finish(Response.json({ home, personalSpace: true })));
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(mocks.showStatus).not.toHaveBeenCalled();
    expect(byId("home-open-chat")).toBeNull();
    expect(byId("home-manage-spaces")).toBeNull();
  });

  it.each([{ ...home, userId: other }, legacy, { ...home, isPersonalHome: undefined }])(
    "rejects a provisioning response that does not confirm this account’s personal space", async invalid => {
      reply(empty);
      reply(invalid);
      await render(true);
      expect(mocks.onOpen).not.toHaveBeenCalled();
      expect(mocks.showStatus).toHaveBeenCalledOnce();
      expect(mocks.unavailable).toHaveBeenCalledOnce();
    },
  );

  it("ignores a late visit after provisioning, even when the account did not change", async () => {
    reply(empty);
    let finish!: (value: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    await render(true);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    invalidateAccountNavigation();
    await act(async () => finish(Response.json(home)));
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(mocks.unavailable).not.toHaveBeenCalled();
  });

  it("does not grant access or offer setup from another account’s shortcut", async () => {
    reply({ home: { ...home, userId: other }, personalSpace: true });
    await render(true);
    expect(mocks.onOpen).not.toHaveBeenCalled();
    expect(byId("home-manage-spaces")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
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
