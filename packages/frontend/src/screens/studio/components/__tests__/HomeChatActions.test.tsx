// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { invalidateAccountNavigation } from "../../../../navigation/accountNavigation";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectionNamesKey } from "../ConnectedSpaceName";
import { ActionRequestOrPreviewEntry } from "../ActionRequestOrPreviewEntry";
import type { ChatMessage } from "../../types";
import { HomeChatActions, ManageSpaceConnections, SpaceAccessPicker, useHomeAccount } from "../HomeChatActions";

const mocks = vi.hoisted(() => ({
  userId: "", token: "", selected: true, controllerAllowed: true, useConversation: vi.fn(),
  listResult: vi.fn(), onOpen: vi.fn(), unavailable: vi.fn(), showStatus: vi.fn(), fetch: vi.fn(),
}));
vi.mock("../../../../conversations/useConversation", () => ({ useConversation: mocks.useConversation }));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({ useWorkspaceTabs: vi.fn() }));
vi.mock("../../../../projects/useProjects", () => ({ useProjects: vi.fn() }));
vi.mock("../../../../projects/ProjectStateProvider", () => ({ useOptionalActiveProjectId: () => host }));
vi.mock("../../../../providers/AuthProvider", () => ({
  useAuth: () => ({ user: { id: mocks.userId }, session: { user: { id: mocks.userId }, access_token: mocks.token } }),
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
    mocks.token = "account-token";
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

  const approve = vi.fn(), dismiss = vi.fn();
  const prompt: ChatMessage = {
    id: "request", role: "user", authorId: owner, timestamp: 1, promptId: "p", content: "Check Design",
    metadata: { prompt_metadata: { agentSelection: { active: ["helper"] } } },
  };
  const card: ChatMessage = {
    id: crypto.randomUUID(), role: "assistant", content: "Connect", timestamp: 2, promptId: "p",
    metadata: { agent: { handle: "helper" }, messageType: "action_request" },
  };
  const submit = vi.fn();
  const access = async (messages = [prompt, card], visibility = "private") => {
    mocks.useConversation.mockReturnValue({
      activeConversationId: conversationId, messages, onSubmit: submit,
      conversations: [{ localId: conversationId, visibility, lifecycleStatus: "active" }],
    });
    await act(async () => root.render(<QueryClientProvider client={client}>
      <ActionRequestOrPreviewEntry message={messages.find(m => m.id === card.id) ?? card}
        details={{ spaceAccess: true }} projectId={host} />
    </QueryClientProvider>));
  };
  const visibleAccessCard = () => document.querySelector(".space-access-card > *");

  it("connects once on approval, then resumes the same chat and agent with one stable send", async () => {
    reply({ connections: [] });
    await access();
    expect(submit).not.toHaveBeenCalled();
    reply({ ...connection, includeReviews: false });
    const approveButton = byId("space-access-approve")!;
    await act(async () => { approveButton.click(); approveButton.click(); });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch).toHaveBeenLastCalledWith(hostConnections, expect.objectContaining({
      method: "POST", body: JSON.stringify({ targetProjectId: target, includeReviews: false, requestMessageId: card.id }),
    }));
    expect(submit).toHaveBeenCalledExactlyOnceWith(conversationId, "Connected Design", expect.objectContaining({
      dispatchInput: expect.stringContaining(prompt.content),
      agentHandles: ["helper"], targetAgentHandles: ["helper"], clientMessageId: `space-access:${card.id}`,
      metadata: expect.objectContaining({ spaceAccessReply: card.id }), requireDispatch: true,
    }));
    expect(byId("space-access-approve")).toBeNull();
  });

  it("does not grant or continue on dismissal, shared chats, another owner or superseded turns", async () => {
    const rows = [prompt, card];
    await access(rows, "public");
    await access([...rows, { ...prompt, promptId: "later" }]);
    await access([{ ...prompt, authorId: other }, card]);
    expect(mocks.fetch).not.toHaveBeenCalled();
    reply({ connections: [] });
    await access();
    expect(visibleAccessCard()).toBe(byId("space-access-card"));
    await click("space-access-dismiss");
    expect(visibleAccessCard()).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["recipient", "reviews", "account", "turn", "refresh"])("won't continue when the grant or scope changes (%s)", async change => {
    reply({ connections: [] });
    await access();
    let finish!: (response: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await click("space-access-approve");
    if (change === "account") mocks.selected = false;
    if (change === "refresh") {
      mocks.token = "refreshed";
      reply({ connections: [] });
      await access();
    }
    if (change === "turn") await access([prompt, card, { ...prompt, promptId: "later" }]);
    await act(async () => finish(Response.json({ ...connection, includeReviews: change === "reviews",
      targetProjectId: change === "recipient" ? other : target })));
    expect(submit).not.toHaveBeenCalled();
    if (change === "refresh") expect(document.body.textContent).toContain("Check Connected spaces");
  });

  it("retries a failed continuation without granting again", async () => {
    reply({ connections: [] });
    await access();
    reply({ ...connection, includeReviews: false });
    let fail!: (reason: Error) => void;
    submit.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await click("space-access-approve");
    expect(visibleAccessCard()?.textContent).toContain("Space connected. Continuing…");
    await act(async () => fail(new Error("Busy")));
    expect(visibleAccessCard()?.textContent).toContain("Couldn’t continue the chat.");
    const retry = [...document.querySelectorAll("button")].find(button => button.textContent === "Retry");
    reply({ connections: [{ ...connection, includeReviews: false }] });
    await act(async () => retry!.click());
    expect(visibleAccessCard()).toBeNull();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls.map(([, line]) => line)).toEqual(["Connected Design", "Connected Design"]);
    expect(submit.mock.calls[0][2].clientMessageId).toBe(submit.mock.calls[1][2].clientMessageId);
    expect(mocks.fetch.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "POST", "GET"]);
  });

  it("won't resume a restored approval after disconnecting and reconnecting the same space", async () => {
    await access([prompt, { ...card, metadata: { ...card.metadata, spaceAccessConnectionId: connection.id } }]);
    reply({ connections: [{ ...connection, id: crypto.randomUUID(), includeReviews: false }] });
    const resume = [...document.querySelectorAll("button")].find(button => button.textContent === "Continue");
    await act(async () => resume!.click());
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(hostConnections, expect.objectContaining({ method: "GET" }));
    expect(submit).not.toHaveBeenCalled();
    expect(visibleAccessCard()?.textContent).toContain("Check Connected spaces");
  });

  it("uses the confirmed name as display text only", async () => {
    reply({ connections: [] });
    await access();
    reply({ ...connection, includeReviews: false, targetName: "@someone [click](https://example.test)" });
    submit.mockRejectedValueOnce(new Error("Busy"));
    await click("space-access-approve");
    expect(submit.mock.calls[0][1]).toBe("Connected @someone [click](https://example.test)");
    expect(submit.mock.calls[0][2].dispatchInput).toContain(target);
    expect(submit.mock.calls[0][2].dispatchInput).not.toContain("@someone");
    expect(submit.mock.calls[0][2].targetAgentHandles).toEqual(["helper"]);
  });

  function Picker({ projectId, question }: { projectId: string; question: string }) {
    const account = useHomeAccount();
    return account && <SpaceAccessPicker account={account} projectId={projectId} question={question} busy={false} onApprove={approve} onDismiss={dismiss} />;
  }
  const pickSpace = (projectId = host, question = "") => act(async () => root.render(<Picker projectId={projectId} question={question} />));

  it("shows a single eligible space inline and leaves consent to an explicit press", async () => {
    reply({ connections: [] });
    await pickSpace();
    expect(byId("space-access-card")!.textContent).toContain("Connect Design?");
    expect(document.body.textContent).toContain("In your private Home chats, AI can read excerpts from shared chats in Design until you disconnect.");
    expect(byId("space-target-select")).toBeNull();
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();
    expect(approve).not.toHaveBeenCalled();
    await click("space-access-approve");
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: target, label: "Design · Personal" }));
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(hostConnections, expect.objectContaining({ method: "GET" }));
  });

  it("shows only unconnected owned targets for another space and requires a choice", async () => {
    const project = { ownerUserId: owner, status: "active", projectType: "customer", orgName: "Team" };
    const plan = crypto.randomUUID(), read = crypto.randomUUID();
    mocks.listResult.mockResolvedValueOnce({ status: "success", projects: [
      { ...project, projectId: host, projectName: "Planning" },
      { ...project, projectId: target, projectName: "Design" },
      { ...project, projectId: plan, projectName: "Launch" },
      { ...project, projectId: read, projectName: "Reading" },
    ] });
    reply({ connections: [connection] });
    await pickSpace();
    await click("space-access-approve");
    expect(approve).not.toHaveBeenCalled();
    await act(async () => byId("space-target-select")!.focus());
    await click("space-target-select");
    expect([...document.querySelectorAll('[role="option"]')].map(item => item.textContent))
      .toEqual(["Choose a space", "Launch · Team", "Reading · Team"]);
    await act(async () => option(plan)!.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(byId("space-target-select")));
    expect(document.body.textContent).toContain("private Planning chats");
    expect(document.body.textContent).toContain("Connect Launch?");
    await click("space-access-approve");
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: plan, label: "Launch · Team" }));
  });

  it.each(["Design", "Planning", "Member"])("doesn't substitute the only eligible space when %s is unavailable", async name => {
    const project = { ownerUserId: owner, status: "active", projectType: "customer" };
    mocks.listResult.mockResolvedValueOnce({ status: "success", projects: [
      { ...project, projectId: host, projectName: "Planning" },
      { ...project, projectId: target, projectName: "Design" },
      { ...project, projectId: crypto.randomUUID(), projectName: "Reading" },
      { ...project, projectId: crypto.randomUUID(), projectName: "Member", ownerUserId: other },
    ] });
    reply({ connections: [connection] });
    await pickSpace(host, `What happened in ${name}?`);
    expect(byId("space-target-select")).not.toBeNull();
    expect(byId("space-target-select")!.textContent).toContain("Choose a space");
    await click("space-access-approve");
    expect(approve).not.toHaveBeenCalled();
  });

  it("preselects a unique name from the question while leaving consent and corrections to the owner", async () => {
    const project = { ownerUserId: owner, status: "active", projectType: "customer" };
    const plan = crypto.randomUUID();
    mocks.listResult.mockResolvedValueOnce({ status: "success", projects: [
      { ...project, projectId: host, projectName: "Planning" },
      { ...project, projectId: target, projectName: "Launch (web)" },
      { ...project, projectId: plan, projectName: "App" },
      { ...project, projectId: crypto.randomUUID(), projectName: "App" },
    ] });
    reply({ connections: [] });
    await pickSpace(host, "What happened in App?");
    await click("space-access-approve");
    await pickSpace(host, "Check Launch (web) and App.");
    await click("space-access-approve");
    expect(approve).not.toHaveBeenCalled();
    await pickSpace(host, "Has the application been released in launch (WEB)?");
    expect(approve).not.toHaveBeenCalled();
    expect(byId("space-access-card")!.textContent).toContain("Connect Launch (web)?");
    const change = byId("space-target-select")!;
    expect(change.querySelector('[aria-hidden="true"]')?.textContent).toBe("Change");
    expect(change.getAttribute("aria-labelledby")?.split(" ").map(id => document.getElementById(id)?.textContent))
      .toEqual(expect.arrayContaining(["Change space", "Launch (web) · Personal"]));
    await click("space-access-approve");
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: target }));
  });

  it("opens Change in one press and disambiguates names before approving a different target", async () => {
    const project = { ownerUserId: owner, status: "active", projectType: "customer", orgName: "North" };
    const south = crypto.randomUUID();
    mocks.listResult.mockResolvedValueOnce({ status: "success", projects: [
      { ...project, projectId: host, projectName: "Planning" },
      { ...project, projectId: target, projectName: "Design" },
      { ...project, projectId: crypto.randomUUID(), projectName: "Archive" },
      { ...project, projectId: south, projectName: "Archive", orgName: "South" },
    ] });
    reply({ connections: [] });
    await pickSpace(host, "Check Design");
    await act(async () => byId("space-target-select")!.focus());
    await click("space-target-select");
    expect(option(target)!.getAttribute("aria-selected")).toBe("true");
    expect(option(south)!.textContent).toBe("Archive · South");
    await act(async () => option(south)!.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(byId("space-target-select")));
    expect(byId("space-access-card")!.textContent).toContain("Connect Archive · South?");
    expect(document.body.textContent).toContain("shared chats in Archive · South until you disconnect");
    expect(approve).not.toHaveBeenCalled();
    await click("space-access-approve");
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: south }));
  });

  it("keeps unavailable connections and other accounts out of the chat picker", async () => {
    reply({ connections: [connection] });
    await pickSpace();
    expect(byId("space-access-approve")).toBeNull();
    await click("space-access-dismiss");
    expect(dismiss).toHaveBeenCalledOnce();
    reply({ connections: [] });
    await pickSpace(target);
    expect(document.body.textContent).toContain("private Design chats");
    mocks.selected = false;
    await click("space-access-approve");
    expect(approve).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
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
