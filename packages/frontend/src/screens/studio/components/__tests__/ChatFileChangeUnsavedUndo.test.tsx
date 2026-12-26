// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  fetchWorkspaceGitDiff,
  fetchWorkspaceGitHistoryReview,
  fetchWorkspaceGitStatus,
  syncToRemote,
  revertWorkspaceGitPaths,
  revertWorkspaceGitCommit,
  recordChangeUndone,
  showStatus,
  runtimeState,
} = vi.hoisted(() => ({
  fetchWorkspaceGitDiff: vi.fn(),
  fetchWorkspaceGitHistoryReview: vi.fn(),
  fetchWorkspaceGitStatus: vi.fn(),
  syncToRemote: vi.fn(),
  revertWorkspaceGitPaths: vi.fn(),
  revertWorkspaceGitCommit: vi.fn(),
  recordChangeUndone: vi.fn(),
  showStatus: vi.fn(),
  runtimeState: {
    runtimeStatuses: [] as Array<{
      runtimeId: string;
      displayName?: string;
      health?: string;
      isPrivateSelfHosted?: boolean;
      origin?: { originId: string; status: string; protocols: string[] };
    }>,
  },
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    workspace: {
      files: { read: vi.fn() },
      git: {
        fetchDiff: fetchWorkspaceGitDiff,
        fetchHistoryReview: fetchWorkspaceGitHistoryReview,
        fetchStatus: fetchWorkspaceGitStatus,
        syncToRemote,
        revertPaths: revertWorkspaceGitPaths,
        revertCommit: revertWorkspaceGitCommit,
      },
    },
  },
}));

vi.mock("../../../../services/runtimeController/changeUndone", () => ({ recordChangeUndone }));

vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({
    effectiveRuntimeId: "runtime-1",
    runtimeReady: true,
    runtimeStatuses: runtimeState.runtimeStatuses,
    desktopOrigin: null,
    desktopOriginProjectId: null,
  }),
}));

vi.mock("../../../../workspace/useWorkspaceVersioning", () => ({
  useWorkspaceVersioning: () => ({ mode: "stateless", recovery: "supported", originId: "gateway-origin", resolved: true }),
}));

vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus }) }));

vi.mock("../../../../projects/ProjectAccessProvider", () => ({
  useOptionalProjectAccess: () => ({ projectCapabilitiesResolved: true, canWriteProject: true }),
}));

vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({ openPanelTab: vi.fn(), requestUrlPush: vi.fn(), openGitDiffTab: vi.fn() }),
}));

import { ChatFileChangeList } from "../ChatFileChangeList";
import { ChatLaterChangesContext, conversationLaterChanges } from "../chatLaterChanges";
import { REQUEST_MESSAGE_UNDO_EVENT } from "../messageUndoRequest";
import type { ChatMessage, ChatMessageFileChange } from "../../types";

// Files outside a page's folder, so each shows its own chip in a chat with no
// card (a page's files read as the page: ChatFileChangeSite.test.tsx).
const APP = "porto-lello/app.js";
const PLAN = "porto-lello/tmp/plan.md";
// What the stopped turn left in the page, as its report recorded it.
const LEFT_AS = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function fileChange(
  path: string,
  changeType: ChatMessageFileChange["changeType"] = "changed",
  folderUndo: ChatMessageFileChange["folderUndo"] = { leftAs: LEFT_AS, changedBefore: false, runtimeId: "runtime-1" },
): ChatMessageFileChange {
  return { path, workspacePath: path, label: path, changeType, lineRanges: [], folderUndo };
}

// The stopped turn's row: its edit to the page, which no save took.
const STOPPED: ChatMessage = {
  id: "msg-stopped",
  role: "assistant",
  content: "",
  timestamp: 1_000,
  files: [fileChange(APP)],
  unsavedReason: "stopped_before_save",
  metadata: { jobId: "job-stopped" },
};

describe("Undo of a change a Stop left unsaved", () => {
  let container: HTMLDivElement;
  let root: Root;
  let undoRequests: Event[];
  const onUndoRequest = (event: Event) => undoRequests.push(event);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    for (const mock of [
      fetchWorkspaceGitDiff,
      fetchWorkspaceGitHistoryReview,
      fetchWorkspaceGitStatus,
      syncToRemote,
      revertWorkspaceGitPaths,
      revertWorkspaceGitCommit,
      recordChangeUndone,
      showStatus,
    ]) {
      mock.mockReset();
    }
    fetchWorkspaceGitDiff.mockResolvedValue({ supported: true, diff: "", truncated: false });
    // The machine that ran the turn serves the folder.
    runtimeState.runtimeStatuses = [
      { runtimeId: "runtime-1", origin: { originId: "runtime-origin", status: "online", protocols: ["http"] } },
    ];
    // The folder's status still lists the page as changed: Undo needs more
    // than that, what the turn left in it.
    fetchWorkspaceGitStatus.mockResolvedValue({
      supported: true,
      dirtyCount: 1,
      dirtyPaths: [{ path: APP, code: " M", embeddedRepoRoot: null }],
      pathGroups: [],
      hasMoreFiles: false,
      busy: false,
      error: null,
    });
    revertWorkspaceGitPaths.mockResolvedValue({ ok: true, reverted: [APP], removed: [] });
    undoRequests = [];
    window.addEventListener(REQUEST_MESSAGE_UNDO_EVENT, onUndoRequest);
    vi.spyOn(window, "confirm");
  });

  afterEach(async () => {
    window.removeEventListener(REQUEST_MESSAGE_UNDO_EVENT, onUndoRequest);
    vi.restoreAllMocks();
    await act(async () => root.unmount());
    container.remove();
    document.querySelectorAll('[data-testid="chat-file-change-revert-dialog"]').forEach((node) => node.remove());
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function renderCard(
    chat: ChatMessage[] = [STOPPED],
    card: { files?: ChatMessageFileChange[]; unsavedReason?: ChatMessage["unsavedReason"]; commitRange?: ChatMessage["commitRange"] } = {},
    owner: { isViewer: boolean; name: string | null } | null = { isViewer: true, name: null },
  ) {
    await act(async () => {
      root.render(
        <ChatLaterChangesContext.Provider value={conversationLaterChanges(chat, () => owner)}>
          <ChatFileChangeList
            files={card.files ?? STOPPED.files ?? []}
            projectId="p1"
            commitRange={card.commitRange}
            unsavedReason={card.unsavedReason === undefined ? "stopped_before_save" : card.unsavedReason}
            messageId={STOPPED.id}
            messageTimestamp={STOPPED.timestamp}
          />
        </ChatLaterChangesContext.Provider>,
      );
    });
    await settle();
  }

  const undoChip = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-revert"]');
  const askChip = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-undo"]');
  const dialog = () => document.querySelector<HTMLElement>('[data-testid="chat-file-change-revert-dialog"]');
  const confirmButton = () =>
    document.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-revert-confirm"]');

  async function openUndo() {
    await act(async () => undoChip()?.click());
    await settle();
  }

  async function pressUndo() {
    await act(async () => confirmButton()?.click());
    await settle();
  }

  // A local test, Nov 2: Undo on a stopped turn's edit posted "Please undo the
  // change from your message at 2:16 PM (id 0abaf85f)." in the person's own
  // bubble, and a routed building turn put the file back, for 4 credits and
  // one of the day's messages.
  it("puts the files back in nobody's name, with no message and so no credit or daily message", async () => {
    await renderCard();
    expect(container.textContent).toContain("Not saved");
    expect(undoChip()?.title).toBe("Put the files back as they were before this turn");

    await openUndo();
    // Studio's own dialog, never the browser's confirm box.
    expect(window.confirm).not.toHaveBeenCalled();
    expect(dialog()?.getAttribute("data-state")).toBe("ready");
    expect(dialog()?.textContent).toContain("This puts the files back as they were before this turn.");

    await pressUndo();
    expect(revertWorkspaceGitPaths).toHaveBeenCalledTimes(1);
    // On the machine that ran the turn, and only while the page still holds
    // what the turn left: the origin checks that as it puts it back.
    expect(revertWorkspaceGitPaths).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p1",
        paths: [APP],
        originId: "runtime-origin",
        runtimeId: "runtime-1",
        routing: "default",
        keep: true,
        expected: { [APP]: LEFT_AS },
      }),
    );
    expect(fetchWorkspaceGitStatus).not.toHaveBeenCalled();
    // No message: nothing reaches the composer, so no turn runs. One hidden
    // line in the chat's history tells the next turn and its routing.
    expect(undoRequests).toHaveLength(0);
    expect(recordChangeUndone).toHaveBeenCalledWith({ projectId: "p1", messageId: STOPPED.id, paths: [APP] });
    expect(revertWorkspaceGitCommit).not.toHaveBeenCalled();
    expect(showStatus).toHaveBeenCalledWith("Those changes are undone.", "success", 4000, undefined);
    // The card says the file is back, with nothing left to save or undo.
    expect(container.textContent).not.toContain("Not saved");
    expect(undoChip()).toBeNull();
    expect(dialog()).toBeNull();
  });

  // History lists what a hosted machine's folder still holds. A person's own
  // computer keeps it to itself.
  it("names the computer, not History, when the turn ran on a person's own", async () => {
    const note = () => container.querySelector('[data-testid="chat-file-change-unsaved-note"]')?.textContent;
    const stopped = {
      ...STOPPED,
      metadata: { jobId: "job-stopped", leaseMetrics: { leasedByRuntimeId: "runtime-1" } },
    };
    const computer = { runtimeId: "runtime-1", isPrivateSelfHosted: true };
    const hosted = { runtimeId: "runtime-2", isPrivateSelfHosted: false };

    runtimeState.runtimeStatuses = [computer, hosted];
    await renderCard([stopped]);
    expect(note()).toBe(
      "Stopped before these changes were saved. They're in the space's folder on the computer that ran this turn.",
    );

    runtimeState.runtimeStatuses = [{ ...computer, runtimeId: "runtime-2" }, { ...hosted, runtimeId: "runtime-1" }];
    await renderCard([stopped]);
    expect(note()).toBe("Stopped before these changes were saved. They're kept under History, in Unsaved work.");

    // The machine that ran it has left the list: nothing says whose it was.
    runtimeState.runtimeStatuses = [hosted];
    await renderCard([stopped]);
    expect(note()).toBe(
      "Stopped before these changes were saved. They're kept under History, in Unsaved work. If this turn ran on a person's own computer, they're in the space's folder there.",
    );
  });

  const retryHead = "a".repeat(40);
  const retryBase = "c".repeat(40);
  const failedSave = {
    ...STOPPED, files: [fileChange(APP)], unsavedReason: "save_failed" as const,
    metadata: { jobId: "job-failed", leaseMetrics: { leasedByRuntimeId: "runtime-2" } },
  };
  const retrySave = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-retry-save"]');
  const saveMachine = {
    runtimeId: "runtime-2", displayName: "Studio Mac", health: "online",
    origin: { originId: "studio-mac-origin", status: "online", protocols: ["http"] },
  };

  it("never directs a teammate to reconnect or save from another person's computer", async () => {
    await renderCard([failedSave], failedSave, { isViewer: false, name: "Ada" });
    expect(container.textContent).toContain("Ada can retry saving");
    expect(container.textContent).not.toContain("Reconnect");
    runtimeState.runtimeStatuses.push(saveMachine);
    for (const owner of [null, { isViewer: false, name: null }]) {
      await renderCard([failedSave], failedSave, owner);
      expect(container.textContent).not.toContain("Studio Mac");
      expect(retrySave()).toBeNull();
    }
    expect(syncToRemote).not.toHaveBeenCalled();
  });

  it("asks before saving current paths on the original machine, then reviews the confirmed version", async () => {
    runtimeState.runtimeStatuses.push(saveMachine);
    syncToRemote.mockResolvedValue({ ok: true, committed: true, rev: retryHead, baseRev: retryBase });
    await renderCard([failedSave], failedSave);
    expect(container.textContent).toContain("Studio Mac");
    await act(async () => retrySave()?.click());
    await settle();
    expect(syncToRemote).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(APP);
    const confirm = document.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-retry-save-dialog-confirm"]');
    await act(async () => confirm?.click());
    await settle();
    expect(syncToRemote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: "p1", paths: [APP], runtimeId: "runtime-2", originId: "studio-mac-origin", routing: "default",
      chatSaveMessageId: failedSave.id,
    }));
    expect(retrySave()).toBeNull();
    expect(container.textContent).toContain("Saved as a new version.");
    expect(container.textContent).toContain("Chat couldn’t record this save.");
    const opened = vi.fn();
    window.addEventListener("instafy:open-git-review", opened, { once: true });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-review"]')?.click());
    expect(opened.mock.calls[0]?.[0].detail.review.entries).toEqual([
      expect.objectContaining({ path: APP, change: { state: "saved", base: retryBase, head: retryHead } }),
    ]);
  });

  it("saves only eligible paths and keeps excluded paths out of the pinned review", async () => {
    runtimeState.runtimeStatuses.push(saveMachine);
    const mixed = { ...failedSave, files: [fileChange(APP), fileChange(PLAN)] };
    syncToRemote.mockResolvedValue({ ok: true, committed: true, rev: retryHead, baseRev: retryBase, chatSaveRecorded: true });
    await renderCard([mixed], mixed);
    await act(async () => retrySave()?.click());
    await settle();
    const dialog = document.querySelector('[data-testid="chat-file-change-retry-save-dialog"]');
    expect(dialog?.textContent).toContain(APP);
    expect(dialog?.textContent).not.toContain(PLAN);
    expect(dialog?.textContent).toContain("excluded from History");
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-retry-save-dialog-confirm"]')?.click());
    await settle();
    expect(syncToRemote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paths: [APP] }));
    expect(container.textContent).toContain("Saved as a new version.");
    expect(container.textContent).not.toContain("Chat couldn’t record");
    const opened = vi.fn();
    window.addEventListener("instafy:open-git-review", opened, { once: true });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-review"]')?.click());
    expect(opened.mock.calls[0]?.[0].detail.review.entries).toEqual([
      expect.objectContaining({ path: APP, change: { state: "saved", base: retryBase, head: retryHead } }),
      expect.objectContaining({ path: PLAN, change: { state: "unsaved" } }),
    ]);
  });

  it("shows a durable saved version after a teammate reloads, without offering another retry", async () => {
    const hydrated = {
      ...failedSave, savedAfterRetry: true as const, unsavedReason: null,
      commitRange: { source: "git" as const, head: retryHead, base: retryBase, savedPaths: [APP] },
    };
    await renderCard([hydrated], hydrated, { isViewer: false, name: "Ada" });
    expect(container.textContent).toContain("Saved as a new version.");
    expect(container.textContent).not.toContain("Not saved");
    expect(container.textContent).not.toContain("Ada can retry");
    expect(retrySave()).toBeNull();
    expect(syncToRemote).not.toHaveBeenCalled();
  });

  it.each(["partial", "unconfirmed"])("keeps the original machine and leaves a %s save pending", async status => {
    runtimeState.runtimeStatuses.push({ ...saveMachine, health: "offline" });
    await renderCard([failedSave], failedSave);
    expect(container.textContent).toContain("Reconnect Studio Mac");
    expect(retrySave()).toBeNull();
    runtimeState.runtimeStatuses = [saveMachine];
    syncToRemote.mockResolvedValue(status === "partial" ? {
      ok: true, committed: true, rev: retryHead, baseRev: retryBase,
      report: { rejectedPaths: [], conflictedPaths: [APP], gitSyncStatus: "partial" },
    } : { ok: false, errorInfo: { code: "write_unconfirmed" } });
    await renderCard([failedSave], failedSave);
    await act(async () => retrySave()?.click());
    await settle();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-retry-save-dialog-confirm"]')?.click());
    await settle();
    expect(syncToRemote).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Not saved");
    expect(showStatus).toHaveBeenCalledWith(
      "Couldn't confirm that all these changes were saved. Check the files in History.", "warning", 6000,
    );
    expect(retrySave()).not.toBeNull();
  });

  // A turn still running in this chat (whose files are on no row yet), a turn
  // in another chat, or the person's own edit changed the page after the
  // stopped turn: the origin finds it no longer holds what the turn left.
  it("puts nothing back when a file changed after the turn", async () => {
    revertWorkspaceGitPaths.mockResolvedValue({
      ok: false,
      conflict: false,
      error: "files changed since the turn left them",
      errorInfo: { status: 409, code: "head_moved", message: "files changed", paths: [APP], routeUnavailable: false },
    });
    await renderCard();
    await openUndo();
    await pressUndo();
    expect(revertWorkspaceGitPaths).toHaveBeenCalledWith(expect.objectContaining({ expected: { [APP]: LEFT_AS } }));
    expect(showStatus).toHaveBeenCalledWith(
      `${APP} changed after this turn, so Undo here would take that back too. Nothing was undone.`,
      "warning",
      9000,
      expect.objectContaining({ actionLabel: "Ask the agent to undo it" }),
    );
    expect(container.textContent).toContain("Not saved");
    expect(undoChip()).not.toBeNull();
    expect(undoRequests).toHaveLength(0);
    expect(recordChangeUndone).not.toHaveBeenCalled();
  });

  it("puts nothing back when a later turn of the chat changed the file since", async () => {
    const later: ChatMessage = {
      id: "msg-later",
      role: "assistant",
      content: "Added a map link.",
      timestamp: 2_000,
      files: [fileChange(APP, "changed", null)],
      metadata: { jobId: "job-later" },
    };
    await renderCard([STOPPED, later]);
    await openUndo();
    expect(dialog()?.getAttribute("data-state")).toBe("changed_later");
    expect(dialog()?.textContent).toContain(
      `A later turn changed ${APP}, so Undo here would take that back too. Nothing was undone.`,
    );
    expect(confirmButton()).toBeNull();
    // The way left is to ask the agent: a message, which the person chooses.
    expect(document.querySelector('[data-testid="chat-file-change-revert-ask-agent"]')).not.toBeNull();
    expect(revertWorkspaceGitPaths).not.toHaveBeenCalled();
    expect(undoRequests).toHaveLength(0);
  });

  it("checks the chat again when Undo is pressed: a later turn may have landed meanwhile", async () => {
    await renderCard();
    await openUndo();
    expect(dialog()?.getAttribute("data-state")).toBe("ready");
    const later: ChatMessage = {
      id: "msg-later",
      role: "assistant",
      content: "Added a map link.",
      timestamp: 2_000,
      files: [fileChange(APP, "changed", null)],
      metadata: { jobId: "job-later" },
    };
    await renderCard([STOPPED, later]);
    await pressUndo();
    expect(revertWorkspaceGitPaths).not.toHaveBeenCalled();
    expect(dialog()?.getAttribute("data-state")).toBe("changed_later");
  });

  // Two Stops in a row on one page, a Stop after a failed save, or the
  // person's own edit: putting the page back as saved would take that back.
  it("puts nothing back when the turn found the file already changed", async () => {
    await renderCard([STOPPED], {
      files: [fileChange(APP, "changed", { leftAs: LEFT_AS, changedBefore: true, runtimeId: "runtime-1" })],
    });
    await openUndo();
    expect(dialog()?.getAttribute("data-state")).toBe("changed_before");
    expect(dialog()?.textContent).toContain(
      `${APP} also holds an earlier change that wasn't saved, so Undo here would take that back too. Nothing was undone.`,
    );
    expect(confirmButton()).toBeNull();
    expect(revertWorkspaceGitPaths).not.toHaveBeenCalled();
  });

  it("says there is nothing to undo when the files read as saved", async () => {
    revertWorkspaceGitPaths.mockResolvedValue({ ok: true, reverted: [], removed: [] });
    await renderCard();
    await openUndo();
    await pressUndo();
    expect(showStatus).toHaveBeenCalledWith(
      "The files don't hold this change any more, so there's nothing to undo here.",
      "warning",
      9000,
      expect.objectContaining({ actionLabel: "Ask the agent to undo it" }),
    );
    expect(container.textContent).toContain("Not saved");
  });

  it("reaches nothing while no machine serves the folder", async () => {
    runtimeState.runtimeStatuses = [];
    await renderCard();
    await openUndo();
    expect(dialog()?.getAttribute("data-state")).toBe("machine_off");
    expect(dialog()?.textContent).toContain("The space's machine isn't running");
    expect(revertWorkspaceGitPaths).not.toHaveBeenCalled();
  });

  // A team's turn can run on another machine than the one this person uses.
  it("puts the files back on the machine that ran the turn", async () => {
    runtimeState.runtimeStatuses = [
      { runtimeId: "runtime-1", origin: { originId: "runtime-origin", status: "online", protocols: ["http"] } },
      { runtimeId: "runtime-2", origin: { originId: "worker-origin", status: "online", protocols: ["http"] } },
    ];
    await renderCard([STOPPED], {
      files: [fileChange(APP, "changed", { leftAs: LEFT_AS, changedBefore: false, runtimeId: "runtime-2" })],
    });
    await openUndo();
    await pressUndo();
    expect(revertWorkspaceGitPaths).toHaveBeenCalledWith(
      expect.objectContaining({ originId: "worker-origin", runtimeId: "runtime-2" }),
    );
  });

  // The space's history leaves tmp and dependency folders out, so the
  // folder's origin neither lists nor puts them back: Undo leaves them, as a
  // saved change's Undo does, and marks only what it put back.
  it("leaves the files the space's history leaves out as they are", async () => {
    await renderCard([STOPPED], { files: [fileChange(APP), fileChange(PLAN, "created")] });
    await openUndo();
    await pressUndo();
    expect(revertWorkspaceGitPaths).toHaveBeenCalledWith(
      expect.objectContaining({ paths: [APP], expected: { [APP]: LEFT_AS } }),
    );
    expect(container.textContent).toContain("1 undone");
    expect(container.textContent).toContain("app.js(reverted)");
    expect(container.textContent).not.toContain("plan.md(removed)");
  });

  // A failed save's files are no stopped turn's report, and the usual
  // failed save already committed them on the machine: its Undo asks the
  // agent, as before. So does a report that says nothing of what the turn
  // left in its files (an older runtime's).
  it("keeps the Undo that asks the agent for a failed save, or a report with no record of the files", async () => {
    await renderCard([STOPPED], { files: [fileChange(APP, "changed", null)], unsavedReason: "save_failed" });
    expect(undoChip()).toBeNull();
    expect(askChip()).not.toBeNull();
    await renderCard([STOPPED], { files: [fileChange(APP, "changed", null)] });
    expect(undoChip()).toBeNull();
    expect(askChip()).not.toBeNull();
  });

  it("says so, and leaves the files, when the agent is saving", async () => {
    revertWorkspaceGitPaths.mockResolvedValue({
      ok: false,
      conflict: false,
      error: "lease held",
      errorInfo: { status: 409, code: "lease_conflict", message: "lease held", routeUnavailable: false },
    });
    await renderCard();
    await openUndo();
    await pressUndo();
    expect(showStatus).toHaveBeenCalledWith("The agent is saving right now. Try again in a moment.", "warning", 6500, undefined);
    expect(container.textContent).toContain("Not saved");
    expect(undoChip()).not.toBeNull();
  });

  // The chat's next turn puts a change a Stop left unsaved back before it
  // changes anything, as this row's own Undo does, and the controller records
  // the line an Undo leaves. The row then reads as undone: its Undo is spent,
  // and nothing here can take back what the next turn did to the same file.
  it("reads Undone once the next turn put the change back, with no Undo left to press", async () => {
    const putBack: ChatMessage = {
      id: "line-put-back",
      role: "assistant",
      content:
        "The change from “Add a warranty column.” was stopped before it was saved, so it was taken back before the next change",
      timestamp: 1_900,
      metadata: {
        source: "controller",
        kind: "change_undone",
        presentation: { hidden: true },
        undoneMessageId: STOPPED.id,
        undoneRunId: "run-stopped",
        undonePaths: [APP],
        putBackByJobId: "job-later",
      },
    };
    const later: ChatMessage = {
      id: "msg-later",
      role: "assistant",
      content: "Added the battery column.",
      timestamp: 2_000,
      files: [fileChange(APP, "changed", null)],
      metadata: { source: "agent", jobId: "job-later" },
    };
    await renderCard([STOPPED, putBack, later]);
    expect(container.textContent).toContain("Undone");
    expect(container.textContent).not.toContain("Not saved");
    expect(container.textContent).not.toContain("Saved later");
    expect(undoChip()).toBeNull();
    expect(askChip()).toBeNull();
    expect(container.querySelector('[data-testid="chat-file-change-review"]')).toBeNull();
    expect(revertWorkspaceGitPaths).not.toHaveBeenCalled();
    expect(recordChangeUndone).not.toHaveBeenCalled();
  });

  // The next turn could not put the change back (the person had changed the
  // file since), and its save took the file: its reply names this row, which
  // then says a later change saved it, never Not saved. Review changes stays,
  // and Undo says why it can't take this change back alone.
  it("says a later change saved it once that turn's save took the file", async () => {
    const later: ChatMessage = {
      id: "msg-later",
      role: "assistant",
      content: "Added the battery column.\n\nThis also saved what was left of the change that was stopped earlier.",
      timestamp: 2_000,
      files: [fileChange(APP, "changed", null)],
      metadata: {
        source: "agent",
        jobId: "job-later",
        artifacts: [
          { kind: "stopped-turn/saved-later", metadata: { changes: [{ messageId: STOPPED.id, paths: [APP] }] } },
        ],
      },
    };
    await renderCard([STOPPED, later]);
    expect(container.textContent).toContain("Saved later");
    expect(container.textContent).not.toContain("Not saved");
    expect(container.querySelector('[data-testid="chat-file-change-unsaved-note"]')?.textContent).toBe(
      "Stopped before these changes were saved. A later change saved what was left of them with its own.",
    );
    expect(container.querySelector('[data-testid="chat-file-change-review"]')).not.toBeNull();
    await openUndo();
    expect(dialog()?.getAttribute("data-state")).toBe("changed_later");
    expect(dialog()?.textContent).toContain(
      `A later turn changed ${APP}, so Undo here would take that back too. Nothing was undone.`,
    );
    expect(document.querySelector('[data-testid="chat-file-change-revert-ask-agent"]')).not.toBeNull();
    expect(revertWorkspaceGitPaths).not.toHaveBeenCalled();

    // A later turn that only changed the file, with no such word from its
    // save, leaves the row as it was.
    await renderCard([STOPPED, { ...later, metadata: { source: "agent", jobId: "job-later" } }]);
    expect(container.textContent).toContain("Not saved");
    expect(container.textContent).not.toContain("Saved later");
  });

  // A later save took one of the stopped change's two files, and the other
  // is still unsaved in the folder: the row does not say its changes were
  // saved. It does once a save has taken every file still on the row.
  it("says Saved later only once a later save took every file the row still shows", async () => {
    const OTHER = "porto-lello/data.js";
    const files = [fileChange(APP), fileChange(OTHER)];
    const stopped: ChatMessage = { ...STOPPED, files };
    const reply = (id: string, jobId: string, path: string): ChatMessage => ({
      id,
      role: "assistant",
      content: "Done.",
      timestamp: 2_000,
      files: [fileChange(path, "changed", null)],
      metadata: {
        source: "agent",
        jobId,
        artifacts: [{ kind: "stopped-turn/saved-later", metadata: { changes: [{ messageId: stopped.id, paths: [path] }] } }],
      },
    });
    await renderCard([stopped, reply("msg-later", "job-later", APP)], { files });
    expect(container.querySelector('[data-testid="chat-file-change-unsaved"]')?.textContent).toBe("Not saved");
    expect(container.textContent).not.toContain("Saved later");

    await renderCard([stopped, reply("msg-later", "job-later", APP), reply("msg-last", "job-last", OTHER)], { files });
    expect(container.querySelector('[data-testid="chat-file-change-unsaved"]')?.textContent).toBe("Saved later");

    // A file no save ever takes (the space's history leaves it out) does not
    // keep the row at Not saved.
    await renderCard([stopped, reply("msg-later", "job-later", APP)], {
      files: [fileChange(APP), fileChange(PLAN, "created")],
    });
    expect(container.querySelector('[data-testid="chat-file-change-unsaved"]')?.textContent).toBe("Saved later");
  });

  // The person asked the agent to undo the stopped change (this row's "Ask
  // the agent to undo it"), and that turn's save took the file: its reply
  // says what became of the change, and this row is not told a later change
  // saved it.
  it("does not say Saved later for a save by the turn asked to undo the change", async () => {
    const asked: ChatMessage = {
      id: "msg-asked",
      role: "assistant",
      content: "Took the warranty column out.",
      timestamp: 2_000,
      files: [fileChange(APP, "changed", null)],
      metadata: {
        source: "agent",
        jobId: "job-asked",
        artifacts: [
          {
            kind: "stopped-turn/saved-later",
            metadata: { changes: [{ messageId: STOPPED.id, paths: [APP], undoAsked: true }] },
          },
        ],
      },
    };
    await renderCard([STOPPED, asked]);
    expect(container.textContent).toContain("Not saved");
    expect(container.textContent).not.toContain("Saved later");
  });
});
