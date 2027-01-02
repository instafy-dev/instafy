// @vitest-environment jsdom

import { focusManager, notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerAutomation } from "../../../../sdk/instafy";
import type { RunRecord } from "../../../../types";
import { ControllerApiError } from "../../../../services/runtimeController/core";
import type { FetchControllerRunsResult } from "../../../../services/runtimeController/runs";
import { StudioDraftsProvider, useStudioDraftStore } from "../../../../workspace/StudioDrafts";
import { chooseSelectValue, readSelectValue } from "../../../../test-utils/select";
import { AutomationsPanel } from "../AutomationsPanel";

const mocks = vi.hoisted(() => ({
  allowManagedAi: true,
  role: "owner",
  proposal: vi.fn(), allowProposal: vi.fn(), revokeProposal: vi.fn(),
  connections: vi.fn(), revoke: vi.fn(), pendingOffer: vi.fn(), preview: vi.fn(), accept: vi.fn(),
  list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), stopJobs: vi.fn(), requirements: vi.fn(), agents: vi.fn(),
  openConversationTab: vi.fn(), requestUrlPush: vi.fn(), createConversation: vi.fn(),
  conversations: [] as Array<{ localId: string; controllerId: string | null; lifecycleStatus?: string }>,
  fetchRuns: vi.fn(), showStatus: vi.fn(), projectId: "project-a", userId: "user-a",
  runs: {} as Record<string, RunRecord>,
}));
vi.mock("../../../../providers/AuthProvider", () => ({ useAuth: () => ({ user: { id: mocks.userId } }) }));
vi.mock("../../../../projects/ProjectAccessProvider", () => ({
  useOptionalProjectAccess: () => ({ effectiveProjectRole: mocks.role, canWriteProject: true }),
}));
vi.mock("../../../../projects/useProjects", () => ({ useProjects: () => ({ activeProjectId: mocks.projectId }) }));
vi.mock("../../../../runtime/RuntimeStateProvider", () => ({ useOptionalRuntimeState: () => ({ runs: mocks.runs }) }));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: mocks.showStatus }) }));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({ useWorkspaceTabs: () => ({ openConversationTab: mocks.openConversationTab, requestUrlPush: mocks.requestUrlPush }) }));
vi.mock("../../../../conversations/ConversationsProvider", () => ({ useConversations: () => ({
  createConversation: mocks.createConversation,
  resolveConversationByController: (id: string) => mocks.conversations.find((chat) => chat.controllerId === id) ?? null,
}) }));
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    automations: {
      getPendingOffer: mocks.pendingOffer, previewOffer: mocks.preview, acceptOffer: mocks.accept,
      listConnections: mocks.connections, revokeConnection: mocks.revoke,
      getProposalPermission: mocks.proposal, grantProposalPermission: mocks.allowProposal, revokeProposalPermission: mocks.revokeProposal,
      listForProject: mocks.list, create: mocks.create, update: mocks.update, delete: mocks.remove,
    },
    runs: { fetch: mocks.fetchRuns },
    agents: { list: mocks.agents },
  },
}));
vi.mock("../../../../features/turnEngineRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../features/turnEngineRegistry")>()),
  turnEngineAgentAiOf: (provider?: string | null) => (provider === "claude-code" ? { engineId: provider } : null),
}));
vi.mock("../../../../services/runtimeController/conversationStop", () => ({ stopConversationJobs: mocks.stopJobs }));
vi.mock("../../../../services/runtimeController/credentials", () => ({ getCredentialRequirements: mocks.requirements }));
vi.mock("../useProjectAiPolicy", () => ({ useProjectAiPolicy: () => ({ managedAiInSpace: mocks.allowManagedAi }) }));
vi.mock("../SettingsShell", () => ({ SettingsShell: ({ children, actions }: { children: ReactNode; actions: ReactNode }) => <div>{actions}{children}</div> }));
vi.mock("../../../../components/aria/StudioModal", () => ({ StudioDialogModal: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => isOpen ? <div role="dialog">{children}</div> : null }));

let draftStore: ReturnType<typeof useStudioDraftStore>;
function DraftProbe() { draftStore = useStudioDraftStore(); return null; }

const automation: ControllerAutomation = {
  id: "automation-a", projectId: "project-a", userId: "user-a", name: "Check reports",
  promptText: "Check reports", metadata: {}, scheduleKind: "once", runAt: "2026-09-08T10:00:00Z",
  intervalHours: null, byDay: [], byHour: null, byMinute: null, timezone: "UTC",
  runtimeMode: "auto", runtimeProvider: null, conversationId: "thread-a",
  silentWhenNothingToReport: false, status: "paused", lockedUntil: null,
  lastRunAt: "2026-09-08T10:00:00Z", nextRunAt: null, lastError: null,
  createdAt: "2026-09-08T09:00:00Z", updatedAt: "2026-09-08T10:00:00Z",
};

const completedRun: RunRecord = {
  id: "run-a", projectId: "project-a", sessionId: null, conversationId: "thread-a", promptId: null,
  runType: "prompt", status: "success", progress: 100, progressStage: null, previewUrl: null,
  lastMessage: "Repository access is required before a fix can be made.", metadata: { automation: { id: "automation-a" } },
  createdAt: "2026-09-08T10:00:01Z", updatedAt: "2026-09-08T10:05:00Z",
};

function fetchedRuns(runs: RunRecord[] = []): FetchControllerRunsResult {
  return { runs, notFound: false, unauthorized: false, forbidden: false };
}

const octo = { handle: "octo", credentialId: null as string | null, provider: "openai" };
const reviewer = { handle: "reviewer", credentialId: "credential-b", provider: "openai" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

describe("automation activity and thread navigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    notifyManager.setNotifyFunction((callback) => { act(callback); });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    vi.clearAllMocks();
    mocks.runs = {};
    mocks.conversations = [{ localId: "conv-1", controllerId: "thread-a" }];
    mocks.projectId = "project-a";
    mocks.userId = "user-a";
    mocks.role = "owner";
    mocks.allowManagedAi = true;
    mocks.proposal.mockReset().mockResolvedValue(null);
    mocks.allowProposal.mockReset();
    mocks.revokeProposal.mockReset();
    mocks.pendingOffer.mockReset().mockResolvedValue(null);
    mocks.preview.mockReset();
    mocks.accept.mockReset();
    mocks.connections.mockReset().mockResolvedValue([]);
    mocks.revoke.mockReset().mockResolvedValue(undefined);
    mocks.list.mockReset().mockResolvedValue([automation]);
    mocks.create.mockReset().mockResolvedValue(undefined);
    mocks.update.mockReset().mockResolvedValue(undefined);
    mocks.remove.mockReset().mockResolvedValue(true);
    mocks.stopJobs.mockReset().mockResolvedValue({ ok: true });
    mocks.requirements.mockReset().mockResolvedValue({ managedAi: { enabled: true, dailyPromptLimit: 20 }, hasDefaultCredential: false });
    // The chosen agent may have a different connection from the default agent.
    mocks.agents.mockReset().mockResolvedValue({ success: true, agents: [reviewer, octo] });
    mocks.fetchRuns.mockReset().mockImplementation(async () => fetchedRuns(Object.values(mocks.runs)));
    // Like the app (main.tsx), where a query has to ask for a read on return.
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    focusManager.setFocused(undefined);
    notifyManager.setNotifyFunction((callback) => { callback(); });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });
  async function render({ pendingRunHistory = false, expectedStatus }: { pendingRunHistory?: boolean; expectedStatus?: string } = {}) {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><StudioDraftsProvider><DraftProbe /><AutomationsPanel /></StudioDraftsProvider></QueryClientProvider>));
    // The list mounts a second query for history, which can itself reconcile
    // a live run. Wait for that observable cascade, not a fixed render delay.
    await vi.waitFor(() => {
      const listKey = ["project-automations", mocks.userId, mocks.projectId];
      expect(queryClient.getQueryState(listKey)?.status).toBe("success");
      const loaded = queryClient.getQueryData<ControllerAutomation[]>(listKey)!;
      for (const entry of loaded) {
        expect(container.querySelector(`[data-testid="automation-row-${entry.id}"]`)).not.toBeNull();
      }
      const history = queryClient.getQueryState(["automation-recent-runs", mocks.userId, mocks.projectId]);
      if (pendingRunHistory) {
        expect(history?.fetchStatus).toBe("fetching");
        expect(container.textContent).toContain("Loading recent turn details…");
      } else {
        expect(queryClient.isFetching({ type: "active" })).toBe(0);
        expect(container.textContent).not.toContain("Loading recent turn details…");
      }
      if (expectedStatus) expect(status()).toContain(expectedStatus);
    });
  }
  const status = () => container.querySelector('[data-testid="automation-run-status-automation-a"]')?.textContent;
  const refreshing = () => [...container.querySelectorAll('[role="status"]')]
    .find((node) => node.textContent === "Refreshing automations…") ?? null;
  const byTestId = <T extends HTMLElement>(testId: string) => document.querySelector<T>(`[data-testid="${testId}"]`);
  const press = (testId: string) => act(async () => byTestId(testId)!.click());
  const type = (testId: string, value: string) => act(async () => {
    const field = byTestId<HTMLInputElement | HTMLTextAreaElement>(testId)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const openMenu = async () => {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Automation actions"]')!.click());
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };
  const choose = async (action: string) => {
    const item = (await openMenu()).find((entry) => entry.textContent!.startsWith(action))!;
    await act(async () => item.click());
  };
  const chooseSchedule = (kind: ControllerAutomation["scheduleKind"]) => act(async () => {
    container.querySelector<HTMLInputElement>(`input[type="radio"][value="${kind}"]`)!.click();
  });

  const privateTask = { ...automation, mode: "prompt", resultVisibility: "private" };
  const binding = {
    id: "connection-a", action: "github.repository.metadata.read", repositoryId: "9007199254740993",
    accountId: "12", appId: "13", installationId: "14", grantedAt: "2026-09-08T10:00:00Z",
  };
  const supportTask = { ...privateTask, supportIntake: "enabled", runAt: "2000-01-01T00:00:00Z" };

  const eventTask = {
    ...privateTask, scheduleKind: "event", runAt: null, lastRunAt: null, conversationId: null,
  };

  it("offers a private report draft separately from a schedule in an empty space", async () => {
    mocks.list.mockResolvedValueOnce([]).mockResolvedValue([eventTask]);
    mocks.create.mockResolvedValue(eventTask);
    await render();
    expect(byTestId("automations-create-button")?.textContent).toBe("New schedule");
    await press("automations-create-event");
    expect(document.body.textContent).toContain("verified event source");
    expect(document.body.textContent).toContain("GitHub Issues");
    expect(byTestId("automation-enabled-checkbox")).toBeNull();
    expect(byTestId("automation-timezone-input")).toBeNull();
    expect(byTestId("automation-runtime-provider-input")).toBeNull();
    expect(document.querySelector('input[type="radio"]')).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
    await type("automation-name-input", eventTask.name);
    await type("automation-prompt-input", eventTask.promptText);
    await press("automation-save-button");
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      projectId: mocks.projectId, name: eventTask.name, promptText: eventTask.promptText,
      scheduleKind: "event", status: "paused",
    });
    await vi.waitFor(() => expect(byTestId("automation-review-automation-a")).not.toBeNull());
    expect(mocks.connections).not.toHaveBeenCalled();
    expect(mocks.fetchRuns).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("does not offer a member a new report draft even with space write access", async () => {
    mocks.role = "builder";
    mocks.list.mockResolvedValue([]);
    await render();
    expect(byTestId("automations-create-event")).toBeNull();
    expect(byTestId("automations-create-button")).not.toBeNull();
  });

  it("keeps an unconfirmed event draft save visible and never creates a schedule instead", async () => {
    mocks.list.mockResolvedValue([]);
    mocks.create.mockResolvedValue(automation);
    await render();
    await press("automations-create-event");
    await type("automation-name-input", eventTask.name);
    await type("automation-prompt-input", eventTask.promptText);
    await press("automation-save-button");
    expect(mocks.showStatus).toHaveBeenCalledWith(expect.stringContaining("confirm"), "error", 6000);
    expect(byTestId("automation-save-button")).not.toBeNull();
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("deletes a draft without asking to stop a run or promising to keep a thread", async () => {
    mocks.list.mockResolvedValue([eventTask]);
    await render();
    await choose("Delete");
    expect(document.body.textContent).toContain("Delete draft?");
    expect(document.body.textContent).not.toContain("thread and results stay");
    expect(byTestId("automation-delete-stop-run")).toBeNull();
    await press("automation-delete-dialog-confirm");
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ automationId: eventTask.id });
    expect(mocks.stopJobs).not.toHaveBeenCalled();
  });

  it("lets a draft owner review access and edit only its instructions without a timer or run action", async () => {
    mocks.list.mockResolvedValue([eventTask]);
    mocks.update.mockResolvedValue({ ...eventTask, name: "Investigate", promptText: "Reproduce first." });
    await render();
    const row = byTestId("automation-row-automation-a")!;
    expect(row.textContent).toContain("Paused draft");
    expect(row.textContent).toContain("Waiting for a verified event source");
    expect(row.textContent).not.toMatch(/schedule|every |next run|launch|machine|thread/i);
    await press("automation-review-automation-a");
    await vi.waitFor(() => expect(byTestId("automation-offer-open")).not.toBeNull());
    expect(mocks.pendingOffer).not.toHaveBeenCalled();
    expect(byTestId("automation-enabled-checkbox")).toBeNull();
    expect(byTestId("automation-timezone-input")).toBeNull();
    expect(document.querySelector('input[type="radio"]')).toBeNull();
    await type("automation-name-input", "Investigate");
    await type("automation-prompt-input", "Reproduce first.");
    await press("automation-save-button");
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      automationId: eventTask.id, name: "Investigate", promptText: "Reproduce first.",
    });
    expect((await openMenu()).map((item) => item.textContent)).toEqual(["Edit", "Delete"]);
  });

  it.each([
    ["paused", "Resume", "active"],
    ["active", "Pause", "paused"],
  ])("shows eligible Support reports separately from a %s automation and changes only its status", async (status, action, next) => {
    mocks.list.mockResolvedValue([{ ...supportTask, status }]);
    mocks.update.mockResolvedValue({ ...supportTask, status: next });
    await render();
    const row = byTestId("automation-row-automation-a")!;
    expect(row.textContent).toContain("Support reports");
    expect(row.textContent).toContain("Intake enabled");
    expect(row.textContent).toContain(`Automation ${status}`);
    expect(row.textContent).not.toMatch(/schedule|once|next run/i);
    expect(byTestId("automation-open-thread-automation-a")).not.toBeNull();
    const menu = await openMenu();
    expect(menu.some((item) => item.textContent?.startsWith("Run now"))).toBe(false);
    await act(async () => menu.find((item) => item.textContent === action)!.click());
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ automationId: automation.id, status: next });
    expect(mocks.showStatus).toHaveBeenCalledWith(
      next === "active" ? "Automation resumed." : "Automation paused.", "success", 2500,
    );
  });

  it("does not claim that a Support automation resumed after an empty response", async () => {
    mocks.list.mockResolvedValue([supportTask]);
    mocks.update.mockResolvedValue(null);
    await render();
    await choose("Resume");
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.showStatus).toHaveBeenCalledWith(expect.stringContaining("confirm"), "error", 6000);
  });

  it.each([
    ["unconfigured", "Intake not configured"],
    ["disabled", "Intake disabled"],
    ["retired", "Intake retired"],
  ])("keeps a paused automation distinct from %s Support intake", async (supportIntake, label) => {
    mocks.list.mockResolvedValue([{ ...supportTask, supportIntake, runAt: "2099-01-01T00:00:00Z" }]);
    mocks.update.mockResolvedValue({ ...supportTask, supportIntake, status: "active" });
    await render();
    expect(container.textContent).toContain(label);
    expect(container.textContent).toContain("Automation paused");
    const menu = await openMenu();
    expect(menu.some((item) => item.textContent?.startsWith("Run now"))).toBe(false);
    const resume = menu.find((item) => item.textContent?.startsWith("Resume"));
    if (supportIntake === "retired") {
      expect(resume).toBeUndefined();
    } else {
      expect(resume?.textContent).toContain("Intake stays off");
      await act(async () => resume!.click());
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ automationId: automation.id, status: "active" });
    }
  });

  it("renames a Support automation without resending the exact prompt or changing intake", async () => {
    const task = { ...supportTask, supportIntake: "disabled", promptText: "Check reports.\n" };
    mocks.list.mockResolvedValue([task]);
    mocks.update.mockResolvedValue({ ...task, name: "Investigate reports" });
    mocks.connections.mockResolvedValue([binding]);
    mocks.proposal.mockResolvedValue({ state: "available" });
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-proposal-review")).not.toBeNull());
    expect(byTestId("automation-revoke-connection")).not.toBeNull();
    expect(byTestId("automation-prompt-input")).not.toBeNull();
    expect(byTestId("automation-timezone-input")).toBeNull();
    expect(byTestId("automation-runat-input")).toBeNull();
    expect(byTestId("automation-enabled-checkbox")).toBeNull();
    expect(document.querySelector('input[type="radio"][value="once"]')).toBeNull();
    await type("automation-name-input", "Investigate reports");
    await press("automation-save-button");
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ automationId: automation.id, name: "Investigate reports" });
    expect(mocks.showStatus).toHaveBeenCalledWith("Automation saved.", "success", 2500);
  });

  it("rejects a blank Support prompt and sends an intentional edit with its whitespace intact", async () => {
    const promptText = "  Investigate the report.\n\nSave the result.\n";
    mocks.list.mockResolvedValue([supportTask]);
    mocks.update.mockResolvedValue({ ...supportTask, promptText });
    await render();
    await choose("Edit");
    await type("automation-prompt-input", "   \n");
    await press("automation-save-button");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.showStatus).toHaveBeenCalledWith("Prompt is required.", "error", 3500);
    await type("automation-prompt-input", promptText);
    await press("automation-save-button");
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ automationId: automation.id, promptText });
    expect(mocks.showStatus).toHaveBeenCalledWith("Automation saved.", "success", 2500);
  });

  it("leaves an unchanged Support prompt alone when finishing repository setup", async () => {
    mocks.list.mockResolvedValue([supportTask]);
    await render();
    await choose("Edit");
    await press("automation-save-button");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(byTestId("automation-save-button")).toBeNull();
  });

  it("keeps the Support edit open after an empty save response", async () => {
    mocks.list.mockResolvedValue([supportTask]);
    mocks.update.mockResolvedValue(null);
    await render();
    await choose("Edit");
    await type("automation-name-input", "Investigate reports");
    await press("automation-save-button");
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("confirm"), "error", 6000);
    expect(byTestId<HTMLInputElement>("automation-name-input")?.value).toBe("Investigate reports");
  });

  const offerId = "55555555-5555-4555-8555-555555555555";
  const freshOffer = () => ({
    ...binding, id: offerId, verifiedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  async function openReview() {
    mocks.list.mockResolvedValue([privateTask]);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-offer-open")).not.toBeNull());
    expect(byTestId("automation-offer-input")).toBeNull();
    expect(mocks.pendingOffer).not.toHaveBeenCalled();
    await press("automation-offer-open");
  }
  async function reviewOffer() {
    await openReview();
    await vi.waitFor(() => expect(byTestId("automation-offer-input")).not.toBeNull());
    expect(document.body.textContent).toContain("single verified offer");
    await type("automation-offer-input", offerId);
    expect(mocks.preview).not.toHaveBeenCalled();
    await press("automation-offer-preview");
    await vi.waitFor(() => expect(mocks.preview).toHaveBeenCalledWith({ automationId: automation.id, offerId }));
  }

  it("finds the pending connection only on review and still requires explicit metadata consent", async () => {
    const grant = { ...binding, grantedAt: new Date().toISOString() };
    mocks.pendingOffer.mockResolvedValueOnce(freshOffer());
    mocks.accept.mockResolvedValueOnce({ id: grant.id, grantedAt: grant.grantedAt });
    mocks.connections.mockResolvedValueOnce([]).mockResolvedValueOnce([grant]);
    await openReview();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    expect(mocks.pendingOffer).toHaveBeenCalledExactlyOnceWith({ automationId: privateTask.id });
    expect(byTestId("automation-offer-input")).toBeNull();
    const details = byTestId("automation-offer-details")!.textContent;
    for (const value of ["metadata only", binding.repositoryId, "code", "issue events", "pull requests"]) {
      expect(details).toContain(value);
    }
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
    await press("automation-offer-accept");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Access granted"));
    expect(mocks.accept).toHaveBeenCalledExactlyOnceWith({ automationId: privateTask.id, offerId });
    expect(mocks.allowProposal).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("can check again after a failed or expired lookup without submitting a grant", async () => {
    mocks.pendingOffer.mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ ...freshOffer(), expiresAt: new Date(0).toISOString() })
      .mockResolvedValueOnce(freshOffer());
    await openReview();
    await vi.waitFor(() => expect(byTestId("automation-offer-refresh")).not.toBeNull());
    expect(byTestId("automation-offer-accept")).toBeNull();
    await press("automation-offer-refresh");
    await vi.waitFor(() => expect(document.body.textContent).toContain("offer has expired"));
    expect(byTestId("automation-offer-accept")).toBeNull();
    await press("automation-offer-refresh");
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    expect(mocks.pendingOffer).toHaveBeenCalledTimes(3);
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("ignores a closed review's late response and clears discovered access when the owner changes", async () => {
    const first = deferred<ReturnType<typeof freshOffer>>();
    mocks.pendingOffer.mockReturnValueOnce(first.promise).mockResolvedValueOnce(freshOffer());
    await openReview();
    await vi.waitFor(() => expect(mocks.pendingOffer).toHaveBeenCalledOnce());
    await press("automation-offer-open");
    await press("automation-offer-open");
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await act(async () => first.resolve({ ...freshOffer(), repositoryId: "777" }));
    expect(byTestId("automation-offer-details")?.textContent).toContain(binding.repositoryId);
    mocks.userId = "user-b";
    mocks.list.mockResolvedValue([{ ...privateTask, userId: "user-b" }]);
    await render();
    expect(byTestId("automation-offer-details")).toBeNull();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("rechecks expiry when accepting after a suspended tab wakes", async () => {
    const offer = freshOffer();
    mocks.pendingOffer.mockResolvedValueOnce(offer);
    await openReview();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    vi.setSystemTime(new Date(offer.expiresAt));
    await press("automation-offer-accept");
    expect(byTestId("automation-offer-accept")).toBeNull();
    expect(byTestId("automation-offer-refresh")).not.toBeNull();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("reviews verified IDs, expiry and read-only scope before explicit consent, then confirms the new grant", async () => {
    const offer = freshOffer();
    const grant = { ...binding, grantedAt: new Date().toISOString() };
    mocks.preview.mockResolvedValue(offer);
    mocks.accept.mockResolvedValue({ id: grant.id, grantedAt: grant.grantedAt });
    mocks.connections.mockResolvedValueOnce([]).mockResolvedValueOnce([grant]);
    await reviewOffer();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    const details = byTestId("automation-offer-details")!;
    for (const value of ["metadata only", binding.repositoryId, "App 13", "Installation 14", "Account 12"]) {
      expect(details.textContent).toContain(value);
    }
    expect(details.querySelector<HTMLTimeElement>("time[data-expiry]")?.dateTime).toBe(offer.expiresAt);
    expect(mocks.accept).not.toHaveBeenCalled();
    await press("automation-offer-accept");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Access granted"));
    expect(mocks.accept).toHaveBeenCalledTimes(1);
    expect(mocks.accept).toHaveBeenCalledWith({ automationId: automation.id, offerId });
    expect(mocks.connections).toHaveBeenCalledTimes(2);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(byTestId("automation-offer-accept")).toBeNull();
    expect(byTestId("automation-revoke-connection")).not.toBeNull();
  });

  it("requires another preview when the offer ID changes and blocks expired offers", async () => {
    mocks.preview.mockResolvedValueOnce(freshOffer()).mockResolvedValueOnce({ ...freshOffer(), expiresAt: new Date(0).toISOString() });
    await reviewOffer();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await type("automation-offer-input", "not an ID");
    expect(byTestId("automation-offer-accept")).toBeNull();
    expect(byTestId<HTMLButtonElement>("automation-offer-preview")?.disabled).toBe(true);
    await type("automation-offer-input", offerId);
    await press("automation-offer-preview");
    await vi.waitFor(() => expect(document.body.textContent).toContain("offer has expired"));
    expect(byTestId("automation-offer-accept")).toBeNull();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it.each(["lost", "mismatched"])("checks the list without retry after a %s consent response", async (failure) => {
    const grant = { ...binding, grantedAt: new Date().toISOString() };
    mocks.preview.mockResolvedValueOnce(freshOffer());
    mocks.connections.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...grant, repositoryId: "891" }]);
    if (failure === "lost") mocks.accept.mockRejectedValueOnce(new Error("private diagnostic"));
    else mocks.accept.mockResolvedValueOnce({ id: grant.id, grantedAt: grant.grantedAt });
    await reviewOffer();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await press("automation-offer-accept");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Couldn’t confirm"));
    expect(document.body.textContent).not.toContain("private diagnostic");
    expect(byTestId("automation-connections")?.textContent).toContain("891");
    expect(mocks.connections).toHaveBeenCalledTimes(2);
    expect(mocks.accept).toHaveBeenCalledTimes(1);
    expect(byTestId("automation-offer-accept")).toBeNull();
  });

  it("requires the exact receipt and uses only reads to reconcile an uncertain grant", async () => {
    const grant = { ...binding, grantedAt: new Date().toISOString() };
    mocks.preview.mockResolvedValueOnce(freshOffer());
    mocks.accept.mockResolvedValueOnce({ id: grant.id, grantedAt: grant.grantedAt });
    mocks.connections.mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...grant, id: "another-binding" }])
      .mockResolvedValueOnce([grant]);
    await reviewOffer();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await press("automation-offer-accept");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Couldn’t confirm"));
    await press("automation-connections-refresh");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Access granted"));
    expect(mocks.connections).toHaveBeenCalledTimes(3);
    expect(mocks.accept).toHaveBeenCalledTimes(1);
  });

  it("refreshes repository access on focus within the normal cache window", async () => {
    queryClient.setDefaultOptions({ queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false } });
    mocks.list.mockResolvedValue([privateTask]);
    mocks.connections.mockResolvedValueOnce([binding]).mockResolvedValueOnce([]);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-revoke-connection")).not.toBeNull());
    await act(async () => focusManager.setFocused(false));
    await act(async () => focusManager.setFocused(true));
    await vi.waitFor(() => expect(byTestId("automation-offer-open")).not.toBeNull());
    expect(byTestId("automation-revoke-connection")).toBeNull();
    expect(mocks.connections).toHaveBeenCalledTimes(2);
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it.each([false, true])("returns to setup after consent and revocation when the revoke response is lost=%s", async (lost) => {
    if (lost) mocks.revoke.mockRejectedValueOnce(new Error("lost receipt"));
    const grant = { ...binding, grantedAt: new Date().toISOString() };
    mocks.preview.mockResolvedValueOnce(freshOffer());
    mocks.accept.mockResolvedValueOnce({ id: grant.id, grantedAt: grant.grantedAt });
    mocks.connections.mockResolvedValueOnce([]).mockResolvedValueOnce([grant]).mockResolvedValueOnce([]);
    await reviewOffer();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await press("automation-offer-accept");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Access granted"));
    await press("automation-revoke-connection");
    expect(byTestId("automation-revoke-dialog-confirm")!.closest('[role="dialog"]')?.textContent).toContain("GitHub can still complete a pending auto-merge");
    await press("automation-revoke-dialog-confirm");
    if (lost) {
      await vi.waitFor(() => expect(byTestId("automation-connections-refresh")).not.toBeNull());
      await press("automation-connections-refresh");
    }
    await vi.waitFor(() => expect(byTestId("automation-offer-open")).not.toBeNull());
    expect(byTestId("automation-offer-result")).toBeNull();
    await press("automation-offer-open");
    await vi.waitFor(() => expect(byTestId<HTMLInputElement>("automation-offer-input")?.value).toBe(""));
    expect(byTestId("automation-offer-accept")).toBeNull();
    expect(mocks.connections).toHaveBeenCalledTimes(3);
    expect(mocks.accept).toHaveBeenCalledTimes(1);
    expect(mocks.revoke).toHaveBeenCalledTimes(1);
  });

  it("keeps refresh available for failed consent after revoking an existing connection in the same editor", async () => {
    mocks.list.mockResolvedValue([privateTask]);
    mocks.connections.mockResolvedValueOnce([binding]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...binding, id: "replacement" }]);
    mocks.preview.mockResolvedValueOnce(freshOffer());
    mocks.accept.mockRejectedValueOnce(new Error("lost response"));
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-revoke-connection")).not.toBeNull());
    await press("automation-revoke-connection");
    await press("automation-revoke-dialog-confirm");
    await vi.waitFor(() => expect(byTestId("automation-offer-open")).not.toBeNull());
    await press("automation-offer-open");
    await vi.waitFor(() => expect(byTestId("automation-offer-input")).not.toBeNull());
    await type("automation-offer-input", offerId);
    await press("automation-offer-preview");
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await press("automation-offer-accept");
    await vi.waitFor(() => expect(byTestId("automation-offer-result")?.textContent).toContain("Couldn’t confirm"));
    await press("automation-connections-refresh");
    await vi.waitFor(() => expect(byTestId("automation-revoke-connection")).not.toBeNull());
    expect(byTestId("automation-offer-result")?.textContent).toContain("Couldn’t confirm");
    expect(mocks.connections).toHaveBeenCalledTimes(4);
    expect(mocks.accept).toHaveBeenCalledTimes(1);
    expect(mocks.revoke).toHaveBeenCalledTimes(1);
  });

  it("discards the preview if the owner enables the draft", async () => {
    mocks.preview.mockResolvedValueOnce(freshOffer());
    await reviewOffer();
    await vi.waitFor(() => expect(byTestId("automation-offer-accept")).not.toBeNull());
    await press("automation-enabled-checkbox");
    expect(byTestId("automation-offer-details")).toBeNull();
    expect(byTestId("automation-offer-open")).toBeNull();
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each(["active", "unsupported"])("keeps repository setup out of %s editors", async (situation) => {
    mocks.list.mockResolvedValue([{ ...privateTask, status: situation === "active" ? "active" : "paused" }]);
    if (situation === "unsupported") mocks.connections.mockResolvedValue(null);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(mocks.connections).toHaveBeenCalled());
    expect(byTestId("automation-offer-open")).toBeNull();
    expect(mocks.pendingOffer).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  const permission = { state: "granted", id: "permission-a", grantedAt: "2026-09-09T10:00:00Z" };
  const proposalTarget = { automationId: privateTask.id, connectionId: binding.id };
  async function editConnection(active = false) {
    mocks.list.mockResolvedValue([{ ...privateTask, status: active ? "active" : "paused" }]);
    mocks.connections.mockResolvedValue([binding]);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(mocks.proposal).toHaveBeenCalledWith({ ...proposalTarget, signal: expect.any(AbortSignal) }));
  }

  it("requires a separate decision for an exact publisher scope and confirms consent by reading it back", async () => {
    mocks.proposal.mockResolvedValueOnce({ state: "available" }).mockResolvedValueOnce(permission);
    mocks.allowProposal.mockResolvedValue(permission);
    await editConnection();
    await vi.waitFor(() => expect(byTestId("automation-proposal-review")).not.toBeNull());
    await press("automation-proposal-review");
    const dialog = byTestId("automation-proposal-dialog-confirm")!.closest('[role="dialog"]')!;
    for (const value of [privateTask.id, privateTask.name, privateTask.projectId, binding.repositoryId,
      "Installation 14", "one branch", "pull request", "auto-merge", "credentials", "deploy"]) {
      expect(dialog.textContent).toContain(value);
    }
    await press("automation-proposal-dialog-cancel");
    expect(mocks.allowProposal).not.toHaveBeenCalled();
    await press("automation-proposal-review");
    await press("automation-proposal-dialog-confirm");
    await vi.waitFor(() => expect(byTestId("automation-proposal-revoke")).not.toBeNull());
    expect(mocks.allowProposal).toHaveBeenCalledExactlyOnceWith(proposalTarget);
    expect(mocks.proposal).toHaveBeenCalledTimes(2);
    expect(mocks.accept).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("lets an active owner revoke the exact proposal permission without removing metadata access", async () => {
    mocks.proposal.mockResolvedValueOnce(permission).mockResolvedValueOnce({ state: "revoked" });
    mocks.revokeProposal.mockResolvedValue({ state: "revoked" });
    await editConnection(true);
    await vi.waitFor(() => expect(byTestId("automation-proposal-revoke")).not.toBeNull());
    await press("automation-proposal-revoke");
    expect(byTestId("automation-proposal-dialog-confirm")!.closest('[role="dialog"]')?.textContent).toContain("GitHub can still complete a pending auto-merge");
    expect(mocks.revokeProposal).not.toHaveBeenCalled();
    await press("automation-proposal-dialog-confirm");
    await vi.waitFor(() => expect(byTestId("automation-proposal-revoked")).not.toBeNull());
    expect(mocks.revokeProposal).toHaveBeenCalledExactlyOnceWith({ ...proposalTarget, permissionId: permission.id });
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(byTestId("automation-revoke-connection")).not.toBeNull();
    expect(byTestId("automation-proposal-review")).toBeNull();
  });

  it.each(["unsupported", "active", "revoked"])("keeps metadata usable without proposing on %s connections", async (mode) => {
    mocks.proposal.mockResolvedValue(mode === "unsupported" ? null : { state: mode === "active" ? "available" : "revoked" });
    await editConnection(mode === "active");
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(byTestId("automation-revoke-connection")).not.toBeNull();
    expect(byTestId("automation-proposal-review")).toBeNull();
    expect(byTestId("automation-proposal-revoke")).toBeNull();
    expect(mocks.allowProposal).not.toHaveBeenCalled();
  });

  it.each(["lost", "mismatch"])("refreshes %s proposal consent without retrying the write", async (mode) => {
    mocks.proposal.mockResolvedValueOnce({ state: "available" })
      .mockResolvedValueOnce({ ...permission, id: "another" }).mockResolvedValue(permission);
    if (mode === "lost") mocks.allowProposal.mockRejectedValue(new Error("private diagnostic"));
    else mocks.allowProposal.mockResolvedValue(permission);
    await editConnection();
    await vi.waitFor(() => expect(byTestId("automation-proposal-review")).not.toBeNull());
    await press("automation-proposal-review");
    await press("automation-proposal-dialog-confirm");
    await vi.waitFor(() => expect(byTestId("automation-proposal-refresh")).not.toBeNull());
    expect(document.body.textContent).not.toContain("private diagnostic");
    expect(byTestId("automation-proposal-review")).toBeNull();
    expect(byTestId("automation-proposal-revoke")).toBeNull();
    await press("automation-proposal-refresh");
    await vi.waitFor(() => expect(byTestId("automation-proposal-revoke")).not.toBeNull());
    expect(mocks.allowProposal).toHaveBeenCalledTimes(1);
  });

  it("closes a pending proposal decision when the connection is replaced", async () => {
    mocks.proposal.mockResolvedValue({ state: "available" });
    await editConnection();
    await vi.waitFor(() => expect(byTestId("automation-proposal-review")).not.toBeNull());
    await press("automation-proposal-review");
    mocks.connections.mockResolvedValue([{ ...binding, id: "new", repositoryId: "7890" }]);
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["automation-connections"] }); });
    await vi.waitFor(() => expect(byTestId("automation-connections")?.textContent).toContain("7890"));
    expect(byTestId("automation-proposal-dialog-confirm")).toBeNull();
    expect(mocks.allowProposal).not.toHaveBeenCalled();
  });

  it("shows repository access only in Edit and revokes the exact connection only after confirmation", async () => {
    mocks.list.mockResolvedValue([privateTask]);
    mocks.connections.mockResolvedValueOnce([binding]);
    await render();
    expect(mocks.connections).not.toHaveBeenCalled();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-connections")?.textContent).toContain(binding.repositoryId));
    expect(mocks.connections).toHaveBeenCalledWith({ automationId: automation.id, signal: expect.any(AbortSignal) });
    await press("automation-revoke-connection");
    await press("automation-revoke-dialog-cancel");
    expect(mocks.revoke).not.toHaveBeenCalled();
    await press("automation-revoke-connection");
    await press("automation-revoke-dialog-confirm");
    await vi.waitFor(() => expect(mocks.revoke).toHaveBeenCalledTimes(1));
    expect(mocks.revoke).toHaveBeenCalledWith({ automationId: automation.id, connectionId: binding.id });
    await vi.waitFor(() => expect(byTestId("automation-connections")).toBeNull());
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([{ resultVisibility: "team" }, { mode: "space_review" }, { userId: "other" }, { projectId: "other" }])(
    "does not read private grants for a mismatched automation %o", async (change) => {
      mocks.list.mockResolvedValue([{ ...privateTask, ...change }]);
      await render();
      await choose("Edit");
      expect(mocks.connections).not.toHaveBeenCalled();
      expect(byTestId("automation-connections")).toBeNull();
    },
  );

  it("discards private details and a pending confirmation on an account change", async () => {
    mocks.list.mockResolvedValue([privateTask]);
    mocks.connections.mockResolvedValue([binding]);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-revoke-connection")).not.toBeNull());
    await press("automation-revoke-connection");
    expect(byTestId("automation-revoke-dialog-confirm")).not.toBeNull();
    mocks.userId = "user-b";
    mocks.list.mockResolvedValue([{ ...automation, userId: "user-b" }]);
    await render();
    expect(byTestId("automation-revoke-dialog-confirm")).toBeNull();
    expect(document.body.textContent).not.toContain(binding.repositoryId);
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it("keeps an uncertain revoke separate from a replacement and never retries the write", async () => {
    mocks.list.mockResolvedValue([privateTask]);
    mocks.connections.mockResolvedValueOnce([binding]).mockResolvedValueOnce([
      { ...binding, id: "connection-b", repositoryId: "98765" },
    ]);
    mocks.revoke.mockRejectedValueOnce(new Error("private diagnostic"));
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(byTestId("automation-revoke-connection")).not.toBeNull());
    await press("automation-revoke-connection");
    await press("automation-revoke-dialog-confirm");
    await vi.waitFor(() => expect(byTestId("automation-connections-refresh")).not.toBeNull());
    expect(document.body.textContent).not.toContain("private diagnostic");
    await press("automation-connections-refresh");
    await vi.waitFor(() => expect(byTestId("automation-connections")?.textContent).toContain("98765"));
    expect(mocks.revoke).toHaveBeenCalledTimes(1);
    expect(byTestId("automation-revoke-dialog-confirm")).toBeNull();
  });

  it("keeps a new schedule compact and its time zone visible when Advanced is closed", async () => {
    await render();
    await press("automations-create-button");
    const advanced = byTestId<HTMLDetailsElement>("automation-advanced")!;
    expect(advanced.open).toBe(false);
    expect(advanced.contains(byTestId("automation-runtime-provider-input"))).toBe(true);
    expect(advanced.contains(byTestId("automation-timezone-input"))).toBe(true);
    expect(advanced.contains(byTestId("automation-byhour-input"))).toBe(false);
    expect(advanced.contains(byTestId("automation-enabled-checkbox"))).toBe(false);
    expect(advanced.contains(byTestId("automation-silent-when-nothing-to-report-toggle"))).toBe(false);
    await press("automation-advanced-toggle");
    await type("automation-timezone-input", "Pacific/Auckland");
    await press("automation-advanced-toggle");
    expect(advanced.open).toBe(false);
    const schedule = container.querySelector<HTMLInputElement>('input[type="radio"][value="weekly"]')!;
    expect(schedule.closest('[role="radiogroup"]')?.textContent).toContain("Pacific/Auckland");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([{ runtimeMode: "hosted" }, { runtimeProvider: "custom" }])(
    "opens Advanced for existing machine choices %o", async (machine) => {
      mocks.list.mockResolvedValue([{ ...automation, ...machine }]);
      await render();
      await choose("Edit");
      expect(byTestId<HTMLDetailsElement>("automation-advanced")?.open).toBe(true);
      await press("automation-advanced-toggle");
      await type("automation-name-input", "Review");
      expect(byTestId<HTMLDetailsElement>("automation-advanced")?.open).toBe(false);
      await press("automation-save-button");
      expect(mocks.update.mock.calls[0][0]).toMatchObject(machine);
    },
  );

  it("keeps automation fields visibly labelled as the schedule changes", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automations-create-button"]')!.click());
    const once = container.querySelector<HTMLInputElement>('input[type="radio"][value="once"]')!;
    await act(async () => once.click());
    await press("automation-advanced-toggle");
    for (const [testId, label] of [
      ["automation-name-input", "Name"],
      ["automation-timezone-input", "Timezone"],
      ["automation-prompt-input", "Prompt"],
      ["automation-runat-input", "Run at"],
      ["automation-runtime-provider-input", "Machine provider (optional)"],
    ]) {
      const control = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-testid="${testId}"]`);
      expect(control?.labels?.[0]?.textContent).toBe(label);
    }
    const weekly = container.querySelector<HTMLInputElement>('input[type="radio"][value="weekly"]')!;
    await act(async () => weekly.click());
    expect(container.querySelector<HTMLInputElement>('[data-testid="automation-byhour-input"]')?.labels?.[0]?.textContent).toBe("Hour (0-23)");
    expect(container.querySelector<HTMLInputElement>('[data-testid="automation-byminute-input"]')?.labels?.[0]?.textContent).toBe("Minute (0-59)");
    const weeklySchedule = container.querySelector("fieldset");
    expect(weeklySchedule?.querySelector("legend")?.textContent).toBe("Weekly schedule");
    expect([...weeklySchedule!.querySelectorAll("button")].map(button => button.getAttribute("aria-label"))).toEqual([
      "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
    ]);
  });

  // Settings review, Nov 16: the editor's "Runtime" choice read Auto, Cloud and
  // Existing, the provider field showed "instafy_cloud", and a row said "Auto".
  it("names the machine an automation runs on in machine words, and saves the same modes", async () => {
    mocks.list.mockResolvedValue([
      automation,
      { ...automation, id: "automation-b", name: "Hosted check", runtimeMode: "hosted", conversationId: "thread-b",
        createdAt: "2026-09-08T08:00:00Z" },
      { ...automation, id: "automation-c", name: "Space check", runtimeMode: "existing", conversationId: "thread-c",
        createdAt: "2026-09-08T07:00:00Z" },
    ]);
    await render();
    const row = (id: string) => container.querySelector(`[data-testid="automation-row-${id}"]`)?.textContent ?? "";
    expect(row("automation-a")).toContain("Once · Any machine");
    expect(row("automation-b")).toContain("Once · Hosted machine");
    // "existing" runs on the machine selected in Machines while the controller
    // holds that selection, and otherwise where the space's work goes.
    expect(row("automation-c")).toContain("Once · Default machine");

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automations-create-button"]')!.click());
    await press("automation-advanced-toggle");
    const machine = [...document.querySelectorAll('[role="radiogroup"]')].find((group) => group.textContent?.startsWith("Machine"));
    expect(machine?.textContent).toBe("MachineAnyHostedDefault");
    const provider = document.querySelector<HTMLInputElement>('[data-testid="automation-runtime-provider-input"]')!;
    expect(provider.placeholder).toBe("");
    expect(document.body.textContent).not.toMatch(/runtime|Cloud|Existing|instafy_cloud/i);

    await act(async () => machine!.querySelector<HTMLInputElement>('input[type="radio"][value="existing"]')!.click());
    await act(async () => {
      for (const [testId, value, element] of [
        ["automation-name-input", "Space check", HTMLInputElement],
        ["automation-prompt-input", "Review the latest changes", HTMLTextAreaElement],
      ] as const) {
        const field = document.querySelector(`[data-testid="${testId}"]`)!;
        Object.getOwnPropertyDescriptor(element.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="automation-save-button"]')!.click());
    expect(mocks.create.mock.calls[0][0]).toMatchObject({ runtimeMode: "existing", runtimeProvider: null });
  });

  // "Selected" read as the radio's own state ("Selected, radio button") and
  // promised a pin the controller does not keep.
  it("gives the third machine choice an accessible name that says what it does", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automations-create-button"]')!.click());
    await press("automation-advanced-toggle");
    const machine = [...document.querySelectorAll('[role="radiogroup"]')].find((group) => group.textContent?.startsWith("Machine"))!;
    const radio = (value: string) => machine.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
    const name = radio("existing").getAttribute("aria-label");
    expect(name).toBe(
      "Default machine: the one selected in Machines when it runs, or the space's default when none is",
    );
    expect(radio("existing").hasAttribute("aria-labelledby")).toBe(false);
    // It starts with the visible label, so a voice command for "Default" finds it.
    expect(name?.startsWith(radio("existing").closest("label")?.textContent ?? "-")).toBe(true);
    expect(name).not.toMatch(/\b(?:selected machine|pinned|runtime)\b/i);
    // The other two are named by their own visible words.
    expect(radio("auto").hasAttribute("aria-label")).toBe(false);
    expect(radio("hosted").hasAttribute("aria-label")).toBe(false);
  });

  // An auto automation that names a provider takes only that provider's
  // machines (select_viable_runtime_id), and a self-hosted one fails on the
  // same row with "…this schedule is pinned to a self-hosted machine…".
  it("names the provider's machine on the row when an automation names one", async () => {
    const at = (minute: number) => `2026-09-08T08:${String(minute).padStart(2, "0")}:00Z`;
    mocks.list.mockResolvedValue([
      { ...automation, id: "self-hosted", runtimeMode: "auto", runtimeProvider: "self_hosted", createdAt: at(5) },
      { ...automation, id: "self-hosted-dash", runtimeMode: "auto", runtimeProvider: "Self-Hosted", createdAt: at(4) },
      { ...automation, id: "instafy-cloud", runtimeMode: "auto", runtimeProvider: "instafy-cloud", createdAt: at(3) },
      { ...automation, id: "other-provider", runtimeMode: "hosted", runtimeProvider: "lima-box", createdAt: at(2) },
      { ...automation, id: "cloud-family", runtimeMode: "auto", runtimeProvider: "instafy-cloud-large", createdAt: at(1) },
      // Existing reads no provider, so the row does not name one.
      { ...automation, id: "existing-with-provider", runtimeMode: "existing", runtimeProvider: "self_hosted", createdAt: at(0) },
    ]);
    await render();
    const row = (id: string) => container.querySelector(`[data-testid="automation-row-${id}"]`)?.textContent ?? "";
    expect(row("self-hosted")).toContain("Once · Self-hosted machine");
    expect(row("self-hosted")).not.toContain("Any machine");
    expect(row("self-hosted-dash")).toContain("Once · Self-hosted machine");
    expect(row("instafy-cloud")).toContain("Once · Hosted machine");
    expect(row("other-provider")).toContain("Once · lima-box machine");
    expect(row("cloud-family")).toContain("Once · instafy-cloud-large machine");
    expect(row("existing-with-provider")).toContain("Once · Default machine");
    expect(container.textContent).not.toContain("Any machine");
  });

  it("keeps checkbox and weekday choices local until Save, then sends their explicit values", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automations-create-button"]')!.click());
    const enabled = container.querySelector<HTMLInputElement>('[data-testid="automation-enabled-checkbox"]')!;
    const quiet = container.querySelector<HTMLInputElement>('[data-testid="automation-silent-when-nothing-to-report-toggle"]')!;
    expect(enabled.type).toBe("checkbox");
    expect(quiet.type).toBe("checkbox");
    expect(enabled.checked).toBe(true);
    expect(quiet.checked).toBe(false);
    expect(container.textContent).toContain("Changes apply when you save.");
    await act(async () => { enabled.click(); quiet.click(); });
    await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"][value="weekly"]')!.click());
    const day = (name: string) => [...container.querySelectorAll("button")].find(button => button.textContent === name)!;
    expect(day("Mo").getAttribute("aria-pressed")).toBe("true");
    expect(day("Sa").getAttribute("aria-pressed")).toBe("false");
    await act(async () => { day("Mo").click(); day("Sa").click(); });
    expect(day("Mo").getAttribute("aria-pressed")).toBe("false");
    expect(day("Sa").getAttribute("aria-pressed")).toBe("true");
    expect(mocks.create).not.toHaveBeenCalled();
    await act(async () => {
      for (const [testId, value, element] of [
        ["automation-name-input", "Weekly report", HTMLInputElement],
        ["automation-prompt-input", "Review the latest changes", HTMLTextAreaElement],
      ] as const) {
        const field = container.querySelector(`[data-testid="${testId}"]`)!;
        Object.getOwnPropertyDescriptor(element.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automation-save-button"]')!.click());
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][0]).toMatchObject({
      status: "paused", silentWhenNothingToReport: true, scheduleKind: "weekly", byDay: ["tu", "we", "th", "fr", "sa"],
    });
  });

  const quietSchedule = {
    ...privateTask, scheduleKind: "hourly", intervalHours: 1, silentWhenNothingToReport: true,
    maxSkippedRuns: 2, stopWhenResolved: true, metadata: { agentSelection: { active: ["reviewer"] }, untouched: true },
  };

  it("can pause after resolution and skip quiet checks independently for the chosen agent", async () => {
    mocks.create.mockResolvedValue(quietSchedule);
    await render();
    await press("automations-create-button");
    await type("automation-name-input", "Observe");
    await type("automation-prompt-input", "Tell me about meaningful changes");
    await chooseSchedule("hourly");
    await type("automation-interval-input", "1");
    await vi.waitFor(() => expect(byTestId("automation-interval-hint")).not.toBeNull());
    expect(mocks.agents).toHaveBeenCalledWith({ projectId: "project-a" });
    expect(byTestId("automation-max-skipped-runs")).toBeNull();
    expect(byTestId("automation-stop-when-resolved")).toBeNull();
    await press("automation-silent-when-nothing-to-report-toggle");
    const advanced = byTestId<HTMLDetailsElement>("automation-advanced")!;
    expect(advanced.open).toBe(false);
    expect(advanced.contains(byTestId("automation-max-skipped-runs"))).toBe(true);
    await press("automation-advanced-toggle");
    expect(readSelectValue(byTestId("automation-max-skipped-runs"))).toBe("0");
    const pause = byTestId<HTMLInputElement>("automation-stop-when-resolved")!;
    expect(advanced.contains(pause)).toBe(true);
    expect(pause.checked).toBe(false);
    await press("automation-stop-when-resolved");
    await chooseSelectValue(byTestId("automation-max-skipped-runs"), "2");
    expect(byTestId("automation-interval-hint")?.textContent).toContain("Up to 24 runs a day");
    await chooseSelectValue(byTestId("automation-agent"), "reviewer");
    expect(byTestId("automation-interval-hint")).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
    await press("automation-save-button");
    expect(mocks.create.mock.calls[0][0]).toMatchObject({
      maxSkippedRuns: 2, stopWhenResolved: true, silentWhenNothingToReport: true, metadata: { agentSelection: { active: ["reviewer"] } },
    });
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Automation saved.", "success", 2500);
  });

  it("clears schedule permissions for an agent without CLI access", async () => {
    mocks.agents.mockResolvedValue({ success: true, agents: [octo, { ...reviewer, provider: "claude-code" }] });
    await render();
    await press("automations-create-button");
    await press("automation-silent-when-nothing-to-report-toggle");
    await vi.waitFor(() => expect(byTestId("automation-max-skipped-runs")).not.toBeNull());
    await press("automation-advanced-toggle");
    await chooseSelectValue(byTestId("automation-max-skipped-runs"), "3");
    await press("automation-stop-when-resolved");
    await chooseSelectValue(byTestId("automation-agent"), "reviewer");
    expect(byTestId("automation-max-skipped-runs")).toBeNull();
    expect(byTestId("automation-stop-when-resolved")).toBeNull();
    await chooseSelectValue(byTestId("automation-agent"), "");
    expect(byTestId<HTMLInputElement>("automation-stop-when-resolved")!.checked).toBe(false);
    expect(readSelectValue(byTestId("automation-max-skipped-runs"))).toBe("0");
  });

  it.each([
    { success: false, agents: [] },
    { success: true, agents: [octo, { ...reviewer, provider: "claude-code" }] },
  ])("lets the owner revoke schedule permissions when the agent is unavailable or lacks CLI access %#", async (profiles) => {
    mocks.agents.mockResolvedValue(profiles);
    mocks.list.mockResolvedValue([quietSchedule]);
    mocks.update.mockResolvedValue({ ...quietSchedule, maxSkippedRuns: 0, stopWhenResolved: false });
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(readSelectValue(byTestId("automation-max-skipped-runs"))).toBe("2");
    await press("automation-max-skipped-runs");
    const choices = document.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])');
    expect([...choices].map((choice) => choice.dataset.value)).toEqual(["0"]);
    await act(async () => choices[0]!.click());
    const pause = byTestId<HTMLInputElement>("automation-stop-when-resolved")!;
    expect(pause.checked).toBe(true);
    await press("automation-stop-when-resolved");
    expect(pause.disabled).toBe(true);
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ maxSkippedRuns: 0, stopWhenResolved: false, silentWhenNothingToReport: true });
  });

  it("leaves schedule permissions untouched on a rename and resets both when quiet is cleared", async () => {
    mocks.list.mockResolvedValue([{ ...quietSchedule, metadata: { agentSelection: { mentions: ["reviewer"], active: ["octo"] } } }]);
    mocks.update.mockResolvedValue({ ...quietSchedule, maxSkippedRuns: 0, stopWhenResolved: false });
    await render();
    await choose("Edit");
    expect(document.body.textContent).toContain("@reviewer");
    expect(byTestId<HTMLDetailsElement>("automation-advanced")?.open).toBe(true);
    await vi.waitFor(() => expect(readSelectValue(byTestId("automation-max-skipped-runs"))).toBe("2"));
    await type("automation-name-input", "Check progress");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0].metadata).toBeUndefined();
    expect(mocks.update.mock.calls[0][0].maxSkippedRuns).toBeUndefined();
    expect(mocks.update.mock.calls[0][0].stopWhenResolved).toBeUndefined();
    await choose("Edit");
    await press("automation-silent-when-nothing-to-report-toggle");
    expect(byTestId("automation-max-skipped-runs")).toBeNull();
    expect(byTestId("automation-stop-when-resolved")).toBeNull();
    await press("automation-save-button");
    expect(mocks.update.mock.calls[1][0]).toMatchObject({ maxSkippedRuns: 0, stopWhenResolved: false, silentWhenNothingToReport: false });
  });

  it.each([
    { resultVisibility: "team" }, { mode: "space_review" }, { userId: "other" }, { projectId: "other" },
    { metadata: { agentSelection: { active: ["reviewer", "octo"] } } },
  ])(
    "keeps adaptive settings out of a mismatched schedule %o", async (change) => {
      mocks.list.mockResolvedValue([{ ...quietSchedule, ...change }]);
      await render();
      await choose("Edit");
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(byTestId("automation-max-skipped-runs")).toBeNull();
      expect(byTestId("automation-stop-when-resolved")).toBeNull();
    },
  );

  it("exposes a saved stop without skips and clears it on a switch to once", async () => {
    mocks.list.mockResolvedValue([{ ...quietSchedule, maxSkippedRuns: 0 }]);
    await render();
    await choose("Edit");
    expect(byTestId<HTMLDetailsElement>("automation-advanced")?.open).toBe(true);
    expect(byTestId<HTMLInputElement>("automation-stop-when-resolved")!.checked).toBe(true);
    await chooseSchedule("once");
    expect(byTestId("automation-stop-when-resolved")).toBeNull();
    await chooseSchedule("weekly");
    expect(byTestId<HTMLInputElement>("automation-stop-when-resolved")!.checked).toBe(false);
  });

  it("warns when a controller ignores the chosen stop condition", async () => {
    mocks.list.mockResolvedValue([{ ...quietSchedule, maxSkippedRuns: 0, stopWhenResolved: false }]);
    mocks.update.mockResolvedValue({ ...privateTask, silentWhenNothingToReport: true });
    await render();
    await choose("Edit");
    await press("automation-advanced-toggle");
    await vi.waitFor(() => expect(byTestId("automation-stop-when-resolved")).not.toBeNull());
    await press("automation-stop-when-resolved");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0].stopWhenResolved).toBe(true);
    expect(mocks.update.mock.calls[0][0].maxSkippedRuns).toBeUndefined();
    expect(mocks.showStatus).toHaveBeenLastCalledWith(expect.stringMatching(/pause/i), "warning", expect.any(Number));
    expect(byTestId("automation-save-button")).toBeNull();
  });

  it("warns when a controller ignores the chosen skip limit and closes the saved creation", async () => {
    mocks.create.mockResolvedValue({ ...privateTask, scheduleKind: "weekly", silentWhenNothingToReport: true });
    mocks.agents.mockResolvedValue({ success: true, agents: [octo] });
    await render();
    await press("automations-create-button");
    await type("automation-name-input", "Updates");
    await type("automation-prompt-input", "Check changes");
    await press("automation-silent-when-nothing-to-report-toggle");
    await chooseSchedule("once");
    expect(byTestId("automation-max-skipped-runs")).toBeNull();
    await chooseSchedule("weekly");
    await vi.waitFor(() => expect(byTestId("automation-max-skipped-runs")).not.toBeNull());
    expect(byTestId("automation-agent")).toBeNull();
    await press("automation-advanced-toggle");
    await chooseSelectValue(byTestId("automation-max-skipped-runs"), "7");
    await press("automation-save-button");
    expect(mocks.create.mock.calls[0][0].maxSkippedRuns).toBe(7);
    expect(mocks.create.mock.calls[0][0].metadata).toBeUndefined();
    expect(mocks.showStatus).toHaveBeenLastCalledWith(expect.stringMatching(/skip limit/), "warning", expect.any(Number));
    expect(byTestId("automation-save-button")).toBeNull();
  });

  it("keeps the shared editor actions disabled while saving and preserves a failed draft", async () => {
    let rejectSave!: (reason: Error) => void;
    mocks.create.mockReturnValue(new Promise((_resolve, reject) => { rejectSave = reject; }));
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automations-create-button"]')!.click());
    await act(async () => {
      for (const [testId, value, element] of [
        ["automation-name-input", "Weekly report", HTMLInputElement],
        ["automation-prompt-input", "Review the latest changes", HTMLTextAreaElement],
      ] as const) {
        const field = container.querySelector(`[data-testid="${testId}"]`)!;
        Object.getOwnPropertyDescriptor(element.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    const save = container.querySelector<HTMLButtonElement>('[data-testid="automation-save-button"]')!;
    const cancel = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Cancel")!;
    await act(async () => save.click());
    expect(save.disabled).toBe(true);
    expect(save.textContent).toBe("Saving…");
    expect(cancel.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Close automation editor"]')?.disabled).toBe(true);
    expect(draftStore!.getSnapshot().protections.some(item => !item.discard)).toBe(true);
    await act(async () => cancel.click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => rejectSave(new Error("Review save failed")));
    expect(mocks.showStatus).toHaveBeenCalledWith("Review save failed", "error", 6000);
    expect(save.disabled).toBe(false);
    expect(cancel.disabled).toBe(false);
    expect(container.querySelector<HTMLInputElement>('[data-testid="automation-name-input"]')?.value).toBe("Weekly report");
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="automation-prompt-input"]')?.value).toBe("Review the latest changes");
    expect(draftStore!.getSnapshot().protections.every(item => item.discard)).toBe(true);
  });

  it("does not protect an untouched automation editor and releases the guard when its edit is reverted", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automations-create-button"]')!.click());
    expect(draftStore!.getSnapshot().protections).toHaveLength(0);
    const name = container.querySelector<HTMLInputElement>('[data-testid="automation-name-input"]')!;
    const change = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await change("Daily review");
    expect(draftStore!.getSnapshot().protections).toHaveLength(1);
    await change("");
    expect(draftStore!.getSnapshot().protections).toHaveLength(0);
    const cancel = [...container.querySelectorAll("button")].find(button => button.textContent === "Cancel")!;
    await act(async () => cancel.click());
    expect(container.querySelector('[data-testid="automation-name-input"]')).toBeNull();
  });

  // The controller names the thread by its own ID. A chat that a live message
  // brought has another one here, by which its tab goes: the button did nothing.
  it.each(["View thread", "Open thread"])("%s opens the thread by the ID this page knows it by", async (label) => {
    await render();
    if (label === "Open thread") {
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Automation actions"]')!.click());
    }
    const press = label === "Open thread"
      ? Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((node) => node.textContent === label)
      : container.querySelector<HTMLButtonElement>('[data-testid="automation-open-thread-automation-a"]');
    expect(press?.textContent).toBe(label);
    await act(async () => press!.click());
    expect(mocks.openConversationTab).toHaveBeenCalledTimes(1);
    expect(mocks.openConversationTab).toHaveBeenCalledWith("conv-1", { fallbackConversation: mocks.conversations[0] });
    expect(mocks.createConversation).not.toHaveBeenCalled();
    // The panel in the address must not lead back here.
    expect(mocks.requestUrlPush).toHaveBeenCalledTimes(1);
    expect(mocks.requestUrlPush.mock.invocationCallOrder[0]).toBeLessThan(mocks.openConversationTab.mock.invocationCallOrder[0]);
  });

  it.each([["private", "private"], ["team", "public"]] as const)("opens the thread of a new automation before the chat list has it (%s results)", async (resultVisibility, visibility) => {
    mocks.conversations = [];
    mocks.list.mockResolvedValue([{ ...automation, resultVisibility }]);
    const thread = { localId: "thread-a", controllerId: "thread-a" };
    mocks.createConversation.mockReturnValue(thread);
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automation-open-thread-automation-a"]')!.click());
    expect(mocks.createConversation).toHaveBeenCalledWith({
      localId: "thread-a", controllerId: "thread-a", title: "Check reports", visibility, threadKind: "automation", select: false,
    });
    expect(mocks.openConversationTab).toHaveBeenCalledWith("thread-a", { fallbackConversation: thread });
  });

  it("says where a deleted thread is instead of doing nothing", async () => {
    mocks.conversations = [{ localId: "conv-1", controllerId: "thread-a", lifecycleStatus: "deleted" }];
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="automation-open-thread-automation-a"]')!.click());
    expect(mocks.showStatus).toHaveBeenCalledWith("This thread is in the Trash. Restore it in Chats to open it.", "warning", 5000);
    expect(mocks.requestUrlPush).not.toHaveBeenCalled();
    expect(mocks.openConversationTab).not.toHaveBeenCalled();
  });

  it("lists a weekly schedule's days in the week's order, however they are stored", async () => {
    // The controller keeps them in the alphabet's order.
    mocks.list.mockResolvedValue([{
      ...automation, scheduleKind: "weekly", runAt: null, status: "active", lastRunAt: null,
      byDay: ["fr", "mo", "su", "th", "tu"], byHour: 9, byMinute: 0, timezone: "Europe/Vienna",
      nextRunAt: "2126-09-09T07:00:00Z", silentWhenNothingToReport: true,
    }]);
    await render();
    expect(container.textContent).toContain("MO TU TH FR SU 09:00 (Europe/Vienna) · Any machine · Findings only");
  });

  it("separates schedule completion from a completed turn whose summary still needs action", async () => {
    mocks.runs = { [completedRun.id]: completedRun };
    await render({ expectedStatus: "Turn completed" });
    expect(container.querySelector('[data-testid="automation-schedule-status-automation-a"]')?.textContent).toBe("One-time schedule finished");
    expect(status()).toContain("Turn completed");
    expect(status()).toContain("Repository access is required before a fix can be made.");
    expect(container.querySelector('[data-testid="automation-next-run-automation-a"]')?.textContent).toBe("Next run: None scheduled");
    expect(container.textContent).toContain("Last launch attempt:");
    expect(container.textContent).not.toContain("Done");
  });

  it("shows launch failure separately and does not reuse an older successful turn", async () => {
    mocks.list.mockResolvedValue([{ ...automation, lastError: "Runtime unavailable" }]);
    mocks.runs = { [completedRun.id]: { ...completedRun, createdAt: "2026-09-08T09:00:00Z" } };
    await render();
    expect(container.textContent).toContain("Launch failed: Runtime unavailable");
    expect(container.textContent).not.toContain("Turn completed");
    expect(container.querySelector('[data-testid="automation-open-thread-automation-a"]')).not.toBeNull();
  });

  it("updates from the shared live run state and replaces missing details honestly", async () => {
    await render({ expectedStatus: "Recent turn details are unavailable" });
    expect(status()).toContain("Recent turn details are unavailable");
    mocks.runs = { [completedRun.id]: { ...completedRun, status: "in_progress", lastMessage: "Inspecting the report" } };
    await render({ expectedStatus: "Turn running" });
    expect(status()).toContain("Turn running");
    expect(status()).toContain("Latest update: Inspecting the report");
    mocks.runs = { [completedRun.id]: { ...completedRun, status: "failed" } };
    await render({ expectedStatus: "Turn failed" });
    expect(status()).toContain("Turn failed");
  });

  it("refreshes the saved schedule once when a live check finishes, then offers Resume", async () => {
    const active = { ...quietSchedule, status: "active", maxSkippedRuns: 0 };
    mocks.list.mockResolvedValueOnce([active]).mockResolvedValue([{ ...active, status: "paused" }]);
    mocks.runs = { [completedRun.id]: { ...completedRun, status: "in_progress" } };
    await render({ expectedStatus: "Turn running" });
    expect(mocks.list).toHaveBeenCalledOnce();
    mocks.runs = { [completedRun.id]: { ...completedRun, lastMessage: "The decision is in." } };
    await render({ expectedStatus: "Turn completed" });
    await vi.waitFor(() => expect(container.textContent).toContain("Schedule paused"));
    expect((await openMenu()).some(item => item.textContent === "Resume")).toBe(true);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it("reconciles a check that completed between reading the schedule and its first history", async () => {
    const active = { ...quietSchedule, status: "active", maxSkippedRuns: 0 };
    mocks.list.mockResolvedValueOnce([active]).mockResolvedValue([{ ...active, status: "paused" }]);
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
    await render({ expectedStatus: "Turn completed" });
    await vi.waitFor(() => expect(container.textContent).toContain("Schedule paused"));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.fetchRuns).toHaveBeenCalledOnce();
  });

  it("ignores older completions and reconciles each new check at most once if still active", async () => {
    const active = { ...quietSchedule, status: "active", updatedAt: "2026-09-08T10:06:00Z" };
    mocks.list.mockResolvedValue([active]);
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
    await render({ expectedStatus: "Turn completed" });
    expect(mocks.list).toHaveBeenCalledOnce();
    const next = { ...completedRun, id: "run-b", createdAt: "2026-09-08T11:00:00Z", updatedAt: "2026-09-08T11:05:00Z" };
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([next, completedRun]));
    await act(async () => { await queryClient.refetchQueries({ queryKey: ["automation-recent-runs"] }); });
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    mocks.runs = { [next.id]: next };
    await render({ expectedStatus: "Turn completed" });
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it("loads recent outcomes on the first visit with one bounded request shared by all rows", async () => {
    const secondAutomation = { ...automation, id: "automation-b", conversationId: "thread-b", name: "Second check" };
    const secondRun = { ...completedRun, id: "run-b", conversationId: "thread-b", metadata: { automation: { id: "automation-b" } } };
    mocks.list.mockResolvedValue([automation, secondAutomation]);
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun, secondRun]));
    await render({ expectedStatus: "Turn completed" });
    expect(status()).toContain("Turn completed");
    expect(status()).toContain("Repository access is required");
    expect(container.querySelector('[data-testid="automation-run-status-automation-b"]')?.textContent).toContain("Turn completed");
    expect(mocks.fetchRuns).toHaveBeenCalledExactlyOnceWith({ projectId: "project-a", limit: 100 });
    expect(mocks.runs).toEqual({});
  });

  it("does not present unmatched records in a full recent page as the latest outcome", async () => {
    mocks.fetchRuns.mockResolvedValue(fetchedRuns(Array.from({ length: 100 }, (_, index) => ({
      ...completedRun, id: `other-${index}`, metadata: { automation: { id: "other" } },
    }))));
    await render({ expectedStatus: "Recent turn details are unavailable" });
    expect(status()).toContain("Recent turn details are unavailable");
    expect(status()).not.toContain("Turn completed");
  });

  it.each(["forbidden", "unauthorized", "notFound"] as const)("clears previously authorized run details after %s", async (flag) => {
    mocks.runs = { [completedRun.id]: completedRun };
    await render({ expectedStatus: "Turn completed" });
    expect(status()).toContain("Turn completed");
    mocks.fetchRuns.mockResolvedValue({ ...fetchedRuns(), [flag]: true });
    await act(async () => { await queryClient.refetchQueries({ queryKey: ["automation-recent-runs", "user-a", "project-a"] }); });
    await render({ expectedStatus: "Turn details are unavailable for this account." });
    expect(status()).toBe("Turn details are unavailable for this account.");
    expect(status()).not.toContain(completedRun.lastMessage);
    // Empty client responses can mean a transport failure; they must not
    // resurrect previously authorized text from the shared runtime store.
    mocks.fetchRuns.mockResolvedValue(fetchedRuns());
    await act(async () => { await queryClient.refetchQueries({ queryKey: ["automation-recent-runs", "user-a", "project-a"] }); });
    await render({ expectedStatus: "Recent turn details are unavailable" });
    expect(status()).not.toContain("Turn completed");
  });

  it("does not reuse another account's history or unvalidated live run entries", async () => {
    mocks.runs = { [completedRun.id]: completedRun };
    await render({ expectedStatus: "Turn completed" });
    expect(status()).toContain("Turn completed");
    mocks.userId = "user-b";
    mocks.list.mockResolvedValue([{ ...automation, userId: "user-b" }]);
    const pending = deferred<FetchControllerRunsResult>();
    mocks.fetchRuns.mockReturnValue(pending.promise);
    await render({ pendingRunHistory: true });
    expect(status()).toBe("Loading recent turn details…");
    expect(container.textContent).not.toContain(completedRun.lastMessage);
    await act(async () => pending.resolve(fetchedRuns()));
    await render({ expectedStatus: "Recent turn details are unavailable" });
    expect(status()).not.toContain("Turn completed");
  });

  it("discards the old space's delayed run response after switching spaces", async () => {
    const pending = deferred<FetchControllerRunsResult>();
    mocks.fetchRuns.mockReturnValueOnce(pending.promise).mockResolvedValue(fetchedRuns());
    await render({ pendingRunHistory: true });
    mocks.projectId = "project-b";
    mocks.list.mockResolvedValue([{ ...automation, id: "automation-b", projectId: "project-b", conversationId: "thread-b", name: "New space check" }]);
    await render();
    await act(async () => pending.resolve(fetchedRuns([completedRun])));
    await render();
    expect(container.textContent).toContain("New space check");
    expect(container.textContent).not.toContain(completedRun.lastMessage);
    expect(mocks.fetchRuns).toHaveBeenLastCalledWith({ projectId: "project-b", limit: 100 });
  });

  it("shows unavailable history after a fetch error without claiming no run occurred", async () => {
    mocks.fetchRuns.mockRejectedValue(new Error("Offline"));
    await render({ expectedStatus: "Recent turn details are unavailable" });
    expect(status()).toContain("Recent turn details are unavailable");
    expect(status()).not.toContain("Turn completed");
    expect(container.querySelector('[data-testid="automation-open-thread-automation-a"]')).not.toBeNull();
  });

  it("does not expose a thread button before a thread exists", async () => {
    mocks.list.mockResolvedValue([{ ...automation, conversationId: null, lastRunAt: null, status: "active", nextRunAt: "2026-09-09T10:00:00Z" }]);
    await render();
    expect(container.querySelector('[data-testid="automation-open-thread-automation-a"]')).toBeNull();
    expect(container.textContent).toContain("No launch recorded yet.");
    expect(container.querySelector('[data-testid="automation-next-run-automation-a"]')?.textContent).not.toContain("Not scheduled");
  });

  it("reconciles an unseen live turn once without fetching again for every progress update", async () => {
    mocks.runs = { [completedRun.id]: { ...completedRun, status: "queued" } };
    mocks.fetchRuns.mockResolvedValue(fetchedRuns());
    await render({ expectedStatus: "Recent turn details are unavailable" });
    expect(mocks.fetchRuns).toHaveBeenCalledTimes(2);
    mocks.runs = { [completedRun.id]: { ...completedRun, status: "in_progress", progress: 40 } };
    await render();
    mocks.runs = { [completedRun.id]: completedRun };
    await render();
    expect(mocks.fetchRuns).toHaveBeenCalledTimes(2);
    expect(status()).not.toContain("Turn completed");
  });

  // Dogfooding, Dec 10: a run starts in the background, and the row kept its
  // last launch until the person reloaded the page.
  it("says that a run is starting, and shows it by itself once it has", async () => {
    vi.useFakeTimers();
    const repeating: ControllerAutomation = {
      ...automation, scheduleKind: "hourly", intervalHours: 1, status: "active", lastRunAt: null,
      nextRunAt: new Date(Date.now()).toISOString(), lockedUntil: new Date(Date.now() + 600_000).toISOString(),
    };
    mocks.list.mockResolvedValue([repeating]);
    await render();
    expect(byTestId("automation-launching-automation-a")?.textContent).toBe("Starting a run…");
    expect(mocks.fetchRuns).not.toHaveBeenCalled();
    const menu = container.querySelector('[aria-label="Automation actions"]');

    const refresh = deferred<ControllerAutomation[]>();
    mocks.list.mockReturnValue(refresh.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(refreshing()).toBeNull();
    const started = new Date(Date.now()).toISOString();
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([{ ...completedRun, status: "in_progress", createdAt: started, updatedAt: started }]));
    await act(async () => refresh.resolve([{
      ...repeating, lockedUntil: null, lastRunAt: started, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    }]));
    await vi.waitFor(() => expect(status()).toContain("Turn running"));
    expect(byTestId("automation-launching-automation-a")).toBeNull();
    // The row itself stays, and with it an open menu or the focus.
    expect(container.querySelector('[aria-label="Automation actions"]')).toBe(menu);

    // Then the list rests until the next run is due.
    await act(async () => { await vi.advanceTimersByTimeAsync(3_500_000); });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(101_000); });
    expect(mocks.list.mock.calls.length).toBeGreaterThan(2);
  });

  // The list reads itself by a timer, which rests while the tab is hidden or
  // nobody uses it. The row then kept "Next run" at a time long gone.
  it("catches up when the person comes back to the page, without moving the rows", async () => {
    const repeating: ControllerAutomation = {
      ...automation, scheduleKind: "hourly", intervalHours: 1, status: "active", nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    mocks.list.mockResolvedValue([repeating]);
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
    await render({ expectedStatus: "Turn completed" });
    await act(async () => focusManager.setFocused(false));
    const refresh = deferred<ControllerAutomation[]>();
    mocks.list.mockReturnValue(refresh.promise);
    await act(async () => focusManager.setFocused(true));
    await vi.waitFor(() => expect(refreshing()).not.toBeNull());
    expect(byTestId("automation-row-automation-a")!.compareDocumentPosition(refreshing()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The run started meanwhile shows up too, and no live event told of it.
    const started = "2026-09-08T11:00:00Z";
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([
      { ...completedRun, id: "run-b", status: "in_progress", createdAt: started, updatedAt: started }, completedRun,
    ]));
    await act(async () => refresh.resolve([{ ...repeating, lastRunAt: started }]));
    await vi.waitFor(() => expect(status()).toContain("Turn running"));
    expect(mocks.fetchRuns).toHaveBeenCalledTimes(2);
  });

  it("reads how a run ended when the person comes back to the page", async () => {
    vi.useFakeTimers();
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([{ ...completedRun, status: "in_progress" }]));
    await render({ expectedStatus: "Turn running" });
    await act(async () => focusManager.setFocused(false));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
    await act(async () => focusManager.setFocused(true));
    await vi.waitFor(() => expect(status()).toContain("Turn completed"));
  });

  it("keeps saying that there are none while it reads an empty list again", async () => {
    mocks.list.mockResolvedValue([]);
    await render();
    await vi.waitFor(() => expect(byTestId("automations-empty-state")).not.toBeNull());
    expect(byTestId("automations-empty-state")?.textContent).toContain("event source");
    const refresh = deferred<ControllerAutomation[]>();
    mocks.list.mockReturnValue(refresh.promise);
    await act(async () => focusManager.setFocused(false));
    await act(async () => focusManager.setFocused(true));
    await vi.waitFor(() => expect(refreshing()).not.toBeNull());
    expect(byTestId("automations-empty-state")).not.toBeNull();
    await act(async () => refresh.resolve([automation]));
    await vi.waitFor(() => expect(byTestId("automations-empty-state")).toBeNull());
  });

  // Live test, Dec 11: Run now on a flip planned a week ahead used up that run, and nothing said so.
  it("says which planned run Run now replaces, and which one Resume brings back", async () => {
    const planned = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const when = new Intl.DateTimeFormat(undefined, { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .format(new Date(planned));
    const ahead: Partial<ControllerAutomation> = { status: "active", runAt: planned, nextRunAt: planned, lastRunAt: null };
    const repeating: Partial<ControllerAutomation> = { ...ahead, scheduleKind: "hourly", intervalHours: 1 };
    const now = new Date(Date.now() - 1_000).toISOString();
    const cases: Array<[string, Partial<ControllerAutomation>, string[]]> = [
      ["planned", ahead, [`Run nowInstead of ${when}`, "Pause"]],
      ["run by hand before its time", { ...ahead, status: "paused", nextRunAt: null, lastRunAt: now }, ["Run now", `ResumeRuns on ${when}`]],
      ["paused before its time", { ...ahead, status: "paused" }, ["Run now", `ResumeRuns on ${when}`]],
      ["being started by hand", { ...ahead, nextRunAt: now, lockedUntil: planned }, ["Run now", "Pause"]],
      ["repeating", repeating, ["Run now", "Pause"]],
      ["repeating and paused", { ...repeating, status: "paused" }, ["Run now", "Resume"]],
    ];
    mocks.list.mockResolvedValue(cases.map(([, change], index) => ({ ...automation, conversationId: null, ...change, id: `automation-${index}` })));
    await render();
    for (const [index, [state, , items]] of cases.entries()) {
      const row = byTestId(`automation-row-automation-${index}`)!;
      await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Automation actions"]')!.click());
      const menu = document.querySelector('[role="menu"]')!;
      expect([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent), state)
        .toEqual([items[0], "Edit", items[1], "Delete"]);
      await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
    }
  });

  // Resuming one whose time is over starts it at once, and only Run now says so.
  it("offers Resume for a one-time automation only while its time is still to come", async () => {
    await render();
    expect((await openMenu()).map((item) => item.textContent)).toEqual(["Run now", "Edit", "Open thread", "Delete"]);
  });

  it("starts nothing when the time passes while the menu still offers Resume", async () => {
    vi.useFakeTimers();
    const soon = { ...automation, lastRunAt: null, conversationId: null, runAt: new Date(Date.now() + 600_000).toISOString() };
    mocks.list.mockResolvedValue([soon]);
    await render();
    await choose("Resume");
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ automationId: "automation-a", status: "active" });
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
    await choose("Resume");
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Its time has passed. Run it now, or edit it to choose a new time.", "error", 5000);
  });

  describe("deleting an automation", () => {
    const job = (digit: number) => `00000000-0000-4000-8000-00000000000${digit}`;
    const running = (digit: number, overrides: Partial<RunRecord> = {}): RunRecord => ({
      ...completedRun, id: `run-${digit}`, status: "in_progress", lastMessage: null,
      metadata: { automation: { id: "automation-a" }, jobId: job(digit) }, ...overrides,
    });

    const unchecked = "Couldn't check whether a run is in progress. One that works now finishes in its thread.";

    it("names it first, and Cancel keeps it", async () => {
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
      await render({ expectedStatus: "Turn completed" });
      await choose("Delete");
      expect(byTestId("automation-delete-dialog-detail")?.textContent).toBe("Check reports");
      // Nothing of it runs, so there is nothing to stop.
      expect(byTestId("automation-delete-stop-run")).toBeNull();
      expect(byTestId("automation-delete-run-check")).toBeNull();
      await press("automation-delete-dialog-cancel");
      expect(byTestId("automation-delete-dialog-confirm")).toBeNull();
      expect(mocks.remove).not.toHaveBeenCalled();

      await choose("Delete");
      await press("automation-delete-dialog-confirm");
      expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ automationId: "automation-a" });
      expect(mocks.stopJobs).not.toHaveBeenCalled();
      expect(mocks.showStatus).toHaveBeenLastCalledWith("Automation deleted.", "success", 2500);
    });

    it("also stops its run in progress, and only that", async () => {
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([
        running(1),
        running(2, { status: "success" }),
        // What the person asked in the same thread themselves.
        running(3, { metadata: { jobId: job(3) } }),
        running(4, { metadata: { automation: { id: "automation-b" }, jobId: job(4) } }),
      ]));
      await render({ expectedStatus: "Turn running" });
      await choose("Delete");
      const checkbox = byTestId<HTMLInputElement>("automation-delete-stop-run")!;
      expect(checkbox.checked).toBe(true);
      expect(checkbox.closest("label")?.textContent).toContain("Also stop the run in progress");
      await press("automation-delete-dialog-confirm");
      expect(mocks.stopJobs).toHaveBeenCalledExactlyOnceWith("thread-a", [job(1)]);
      // The other way round, its schedule could start another in between.
      expect(mocks.remove.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopJobs.mock.invocationCallOrder[0]);
      expect(mocks.showStatus).toHaveBeenLastCalledWith("Automation deleted.", "success", 2500);
    });

    it("waits until it knows whether a run is at work", async () => {
      const history = deferred<FetchControllerRunsResult>();
      mocks.fetchRuns.mockReturnValue(history.promise);
      await render({ pendingRunHistory: true });
      await choose("Delete");
      const confirm = byTestId<HTMLButtonElement>("automation-delete-dialog-confirm")!;
      expect(confirm.disabled).toBe(true);
      await act(async () => history.resolve(fetchedRuns([running(1)])));
      await vi.waitFor(() => expect(confirm.disabled).toBe(false));
      expect(byTestId<HTMLInputElement>("automation-delete-stop-run")?.checked).toBe(true);
    });

    it("waits a few seconds at most for that, and then says that it couldn't check", async () => {
      vi.useFakeTimers();
      const history = deferred<FetchControllerRunsResult>();
      mocks.fetchRuns.mockReturnValue(history.promise);
      await render({ pendingRunHistory: true });
      await choose("Delete");
      const confirm = byTestId<HTMLButtonElement>("automation-delete-dialog-confirm")!;
      const note = () => byTestId("automation-delete-run-check")?.textContent ?? null;
      // Most reads are quicker, and the dialog doesn't jump for them.
      expect(note()).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(note()).toBe("Checking for a run in progress…");
      expect(confirm.disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(note()).toBe(unchecked);
      expect(confirm.disabled).toBe(false);
      // An answer that comes after all still counts.
      await act(async () => history.resolve(fetchedRuns([running(1)])));
      await vi.waitFor(() => expect(byTestId<HTMLInputElement>("automation-delete-stop-run")?.checked).toBe(true));
      expect(note()).toBeNull();
    });

    it.each([
      ["brings none", () => mocks.fetchRuns.mockResolvedValue(fetchedRuns())],
      ["fails", () => mocks.fetchRuns.mockRejectedValue(new Error("Offline"))],
      ["is refused", () => mocks.fetchRuns.mockResolvedValue({ ...fetchedRuns(), forbidden: true })],
    ])("says that it couldn't check when the read %s, also after one that went well", async (_case, arrange) => {
      const note = () => byTestId("automation-delete-run-check")?.textContent;
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
      await render({ expectedStatus: "Turn completed" });
      arrange();
      await choose("Delete");
      await vi.waitFor(() => expect(note()).toBe(unchecked));
      expect(byTestId<HTMLButtonElement>("automation-delete-dialog-confirm")?.disabled).toBe(false);
      await press("automation-delete-dialog-cancel");
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([completedRun]));
      await choose("Delete");
      await vi.waitFor(() => expect(note()).toBeUndefined());
    });

    it("says nothing of a check for one that never ran", async () => {
      mocks.list.mockResolvedValue([
        { ...automation, lastRunAt: null, conversationId: null },
        { ...automation, id: "automation-b", conversationId: "thread-b", createdAt: "2026-09-08T08:00:00Z" },
      ]);
      await render();
      await choose("Delete");
      await vi.waitFor(() => expect(byTestId<HTMLButtonElement>("automation-delete-dialog-confirm")?.disabled).toBe(false));
      expect(byTestId("automation-delete-run-check")).toBeNull();
    });

    it.each([
      // The client answers an unreachable controller with no runs at all.
      ["brings none", () => mocks.fetchRuns.mockResolvedValue(fetchedRuns())],
      ["fails", () => mocks.fetchRuns.mockRejectedValue(new Error("Offline"))],
    ])("still offers to stop the run it knows when the next read %s", async (_case, arrange) => {
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([running(1)]));
      await render({ expectedStatus: "Turn running" });
      arrange();
      await choose("Delete");
      await vi.waitFor(() => expect(byTestId<HTMLButtonElement>("automation-delete-dialog-confirm")?.disabled).toBe(false));
      expect(mocks.fetchRuns).toHaveBeenCalledTimes(2);
      expect(status()).toContain("Turn running");
      await press("automation-delete-dialog-confirm");
      expect(mocks.stopJobs).toHaveBeenCalledExactlyOnceWith("thread-a", [job(1)]);
    });

    it("doesn't ask again by itself when the list was gone for a moment", async () => {
      await render();
      await choose("Delete");
      mocks.list.mockRejectedValueOnce(new ControllerApiError({ status: 401, message: "Expired", code: null, details: null }));
      await act(async () => { await queryClient.refetchQueries({ queryKey: ["project-automations", "user-a", "project-a"] }); });
      await vi.waitFor(() => expect(byTestId("automation-delete-dialog-confirm")).toBeNull());
      await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click());
      await vi.waitFor(() => expect(byTestId("automation-row-automation-a")).not.toBeNull());
      expect(byTestId("automation-delete-dialog-confirm")).toBeNull();
    });

    it("lets the run finish when the person says so", async () => {
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([running(1)]));
      await render({ expectedStatus: "Turn running" });
      await choose("Delete");
      await press("automation-delete-stop-run");
      await press("automation-delete-dialog-confirm");
      expect(mocks.remove).toHaveBeenCalledOnce();
      expect(mocks.stopJobs).not.toHaveBeenCalled();
    });

    it.each([
      ["is refused", () => mocks.stopJobs.mockResolvedValue({ ok: false })],
      ["fails", () => mocks.stopJobs.mockRejectedValue(new Error("Offline"))],
    ])("says that the run goes on when stopping it %s", async (_case, arrange) => {
      arrange();
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([running(1)]));
      await render({ expectedStatus: "Turn running" });
      await choose("Delete");
      await press("automation-delete-dialog-confirm");
      expect(mocks.showStatus).toHaveBeenLastCalledWith(
        "Automation deleted, but its run is still going. You can stop it in its thread.", "error", 6000,
      );
    });

    it("takes the row away at once, and says that the run goes on when no answer to its stop comes, also on another screen", async () => {
      vi.useFakeTimers();
      mocks.stopJobs.mockReturnValue(new Promise(() => {}));
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([running(1)]));
      await render({ expectedStatus: "Turn running" });
      await choose("Delete");
      await vi.waitFor(() => expect(byTestId<HTMLButtonElement>("automation-delete-dialog-confirm")?.disabled).toBe(false));
      mocks.list.mockResolvedValue([]);
      await press("automation-delete-dialog-confirm");
      await vi.waitFor(() => expect(byTestId("automation-row-automation-a")).toBeNull());
      await act(async () => root.render(null));
      expect(mocks.showStatus).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(mocks.showStatus).toHaveBeenCalledExactlyOnceWith(
        "Automation deleted, but its run is still going. You can stop it in its thread.", "error", 6000,
      );
    });

    it("stops nothing when the automation couldn't be deleted", async () => {
      mocks.remove.mockResolvedValue(false);
      mocks.fetchRuns.mockResolvedValue(fetchedRuns([running(1)]));
      await render({ expectedStatus: "Turn running" });
      await choose("Delete");
      await press("automation-delete-dialog-confirm");
      expect(mocks.stopJobs).not.toHaveBeenCalled();
      expect(mocks.showStatus).toHaveBeenLastCalledWith("Couldn't delete the automation. Try again.", "error", 6000);
    });
  });

  // The controller takes only a time to come, and the editor sent the old one
  // with every change, so a finished one-time automation couldn't be renamed.
  it("edits a finished one-time automation without its old time, and asks for a new one to run it again", async () => {
    await render();
    await choose("Edit");
    await type("automation-name-input", "Check the reports");
    await press("automation-save-button");
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ name: "Check the reports", scheduleKind: "once" });
    expect(mocks.update.mock.calls[0][0].runAt).toBeUndefined();
    expect(mocks.update.mock.calls[0][0].status).toBeUndefined();

    await choose("Edit");
    await press("automation-enabled-checkbox");
    await press("automation-save-button");
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Choose a time that hasn't passed yet.", "error", 5000);
    await type("automation-runat-input", "2099-01-10T09:00");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[1][0]).toMatchObject({ runAt: "2099-01-10T09:00", status: "active" });
  });

  // It is off since its run, so a new time alone was saved and never ran.
  it("turns a one-time automation that is over back on with a new schedule, unless the person clears the box", async () => {
    const enabled = () => byTestId<HTMLInputElement>("automation-enabled-checkbox")!.checked;
    await render();
    await choose("Edit");
    expect(enabled()).toBe(false);
    await type("automation-runat-input", "2099-01-10T09:00");
    expect(enabled()).toBe(true);
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ runAt: "2099-01-10T09:00", status: "active" });

    await choose("Edit");
    await chooseSchedule("hourly");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[1][0]).toMatchObject({ scheduleKind: "hourly", status: "active" });

    // With its old schedule again there is nothing to turn on, and a cleared box stays clear.
    await choose("Edit");
    await chooseSchedule("hourly");
    await chooseSchedule("once");
    expect(enabled()).toBe(false);
    await type("automation-runat-input", "2099-01-10T09:00");
    await press("automation-enabled-checkbox");
    await type("automation-runat-input", "2099-01-10T10:00");
    expect(enabled()).toBe(false);
    await press("automation-save-button");
    expect(mocks.update.mock.calls[2][0]).toMatchObject({ runAt: "2099-01-10T10:00", status: "paused" });
  });

  it("leaves one paused that the person paused before its time", async () => {
    mocks.list.mockResolvedValue([{ ...automation, lastRunAt: null, conversationId: null, runAt: "2099-01-10T09:00:00Z" }]);
    await render();
    await choose("Edit");
    await type("automation-runat-input", "2099-01-11T09:00");
    expect(byTestId<HTMLInputElement>("automation-enabled-checkbox")?.checked).toBe(false);
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ runAt: "2099-01-11T09:00", status: "paused" });
  });

  // Only a weekly automation has days, so the editor showed none of another.
  it("starts a weekly schedule on the workdays, and asks for a day when there is none", async () => {
    await render();
    await choose("Edit");
    await chooseSchedule("weekly");
    const pressed = () => [...container.querySelectorAll<HTMLButtonElement>('fieldset button[aria-pressed="true"]')];
    expect(pressed().map((button) => button.textContent)).toEqual(["Mo", "Tu", "We", "Th", "Fr"]);
    for (const day of pressed()) await act(async () => day.click());
    await press("automation-save-button");
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Choose at least one day.", "error", 5000);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  // The run pauses its one-time automation when it starts. The open editor
  // still had it as active, and saving a new name ran it a second time.
  it("doesn't run a one-time automation again when an edit from before the run is saved", async () => {
    const planned: ControllerAutomation = {
      ...automation, status: "active", lastRunAt: null, conversationId: null, runAt: "2099-01-10T09:00:00Z", nextRunAt: "2099-01-10T09:00:00Z",
    };
    mocks.list.mockResolvedValue([planned]);
    await render();
    await choose("Edit");
    expect(byTestId<HTMLInputElement>("automation-enabled-checkbox")?.checked).toBe(true);
    await type("automation-name-input", "Check the reports");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ automationId: "automation-a", name: "Check the reports" });
    expect(mocks.update.mock.calls[0][0].status).toBeUndefined();
    expect(mocks.update.mock.calls[0][0].runAt).toBeUndefined();

    await choose("Edit");
    await press("automation-enabled-checkbox");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[1][0].status).toBe("paused");

    // The same clock time elsewhere is another time, so it is sent.
    await choose("Edit");
    await press("automation-advanced-toggle");
    await type("automation-timezone-input", "America/New_York");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[2][0]).toMatchObject({ timezone: "America/New_York", status: "active" });
    expect(mocks.update.mock.calls[2][0].runAt).toMatch(/^2099-01-10T09:00/);
  });

  it("judges whether a time has passed by the automation's own time zone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T10:00:00Z"));
    // It is 22:00 there.
    mocks.list.mockResolvedValue([{ ...automation, timezone: "Pacific/Auckland", runAt: "2026-09-08T09:00:00Z" }]);
    await render();
    await choose("Edit");
    await type("automation-runat-input", "2026-09-08T21:59");
    await press("automation-save-button");
    expect(mocks.showStatus).toHaveBeenLastCalledWith("Choose a time that hasn't passed yet.", "error", 5000);
    expect(mocks.update).not.toHaveBeenCalled();
    // And 06:00 here.
    await press("automation-advanced-toggle");
    await type("automation-timezone-input", "America/New_York");
    await type("automation-runat-input", "2026-09-08T06:01");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ runAt: "2026-09-08T06:01", timezone: "America/New_York" });
  });

  it("omits the account allowance when Instafy AI is off for this space", async () => {
    mocks.allowManagedAi = false;
    mocks.list.mockResolvedValue([{ ...automation, scheduleKind: "hourly", intervalHours: 1 }]);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(byTestId("automation-interval-hint")).toBeNull();
  });

  it("takes only whole hours as an interval, and says what every hour takes of the daily prompts", async () => {
    mocks.list.mockResolvedValue([{ ...automation, scheduleKind: "hourly", intervalHours: 24 }]);
    await render();
    await choose("Edit");
    expect(byTestId("automation-interval-hint")).toBeNull();
    for (const hours of ["0", "0.5", ""]) {
      await type("automation-interval-input", hours);
      await press("automation-save-button");
      expect(mocks.showStatus).toHaveBeenLastCalledWith(
        "Enter a whole number of hours. Every hour is the fastest repeat.", "error", 5000,
      );
      mocks.showStatus.mockClear();
    }
    expect(mocks.update).not.toHaveBeenCalled();
    await type("automation-interval-input", "1");
    await vi.waitFor(() => expect(byTestId("automation-interval-hint")?.textContent).toBe(
      "That's 24 runs a day. Instafy AI includes 20 prompts a day, so some won't start.",
    ));
    const input = byTestId<HTMLInputElement>("automation-interval-input")!;
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toContain("24 runs a day");
    await press("automation-save-button");
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ scheduleKind: "hourly", intervalHours: 1 });
  });

  it.each([
    ["the person's default connection", () => mocks.requirements.mockResolvedValue(
      { managedAi: { enabled: true, dailyPromptLimit: 20 }, hasDefaultCredential: true },
    )],
    ["a connection chosen for Octo alone", () => mocks.agents.mockResolvedValue(
      { success: true, agents: [reviewer, { ...octo, credentialId: "credential-a" }] },
    )],
    ["Claude Code", () => mocks.agents.mockResolvedValue({ success: true, agents: [{ ...octo, provider: "claude-code" }] })],
    ["an AI it couldn't read", () => mocks.agents.mockResolvedValue({ success: false, agents: [], error: "Offline" })],
  ])("says nothing of Instafy AI's prompts when the runs use %s", async (_case, arrange) => {
    arrange();
    mocks.list.mockResolvedValue([{ ...automation, scheduleKind: "hourly", intervalHours: 1 }]);
    await render();
    await choose("Edit");
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(byTestId("automation-interval-hint")).toBeNull();
  });
});
