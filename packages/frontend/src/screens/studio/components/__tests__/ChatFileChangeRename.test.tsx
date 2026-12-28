// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchDiff, runtimeState } = vi.hoisted(() => ({
  fetchDiff: vi.fn(),
  runtimeState: { runtimeReady: true },
}));

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    workspace: { files: { read: vi.fn() }, git: { fetchDiff, fetchHistoryReview: vi.fn(), revertPaths: vi.fn(), revertCommit: vi.fn() } },
  },
}));
vi.mock("../../../../runtime/useRuntime", () => ({
  useRuntime: () => ({
    effectiveRuntimeId: "runtime-1",
    runtimeReady: runtimeState.runtimeReady,
    runtimeStatuses: [],
    desktopOrigin: null,
    desktopOriginProjectId: null,
  }),
}));
vi.mock("../../../../workspace/useWorkspaceVersioning", () => ({
  useWorkspaceVersioning: () => ({ mode: "stateless", originId: "gateway-origin", recovery: "supported", resolved: true }),
}));
vi.mock("../../../../status/useStatus", () => ({ useStatus: () => ({ showStatus: vi.fn() }) }));
vi.mock("../../../../projects/ProjectAccessProvider", () => ({
  useOptionalProjectAccess: () => ({ projectCapabilitiesResolved: true, canWriteProject: true }),
}));
vi.mock("../../../../workspace/WorkspaceTabsProvider", () => ({
  useWorkspaceTabs: () => ({ openPanelTab: vi.fn(), requestUrlPush: vi.fn(), openGitDiffTab: vi.fn() }),
}));

import { ChatFileChangeList } from "../ChatFileChangeList";
import { ChatLaterChangesContext, conversationLaterChanges } from "../chatLaterChanges";
import type { ChatMessage, ChatMessageFileChangeType } from "../../types";

// "Rename the page to home.html and call the bakery Ana's Oven": a save lists
// the one page twice, as a file removed and one added. The row read "Edited 2
// files +134 -134" of a change of three lines.
const PAGE = [
  "<!doctype html>", "<title>Corner Bakery</title>", "<body>", "<h1>Corner Bakery</h1>",
  "<p>Fresh bread daily.</p>", "<footer>Corner Bakery</footer>", "</body>", "</html>",
];
const RENAMED = PAGE.map((line) => line.replace("Corner Bakery", "Ana's Oven"));

const created = (path: string, lines: string[]) =>
  [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`), ""].join("\n");
const deleted = (path: string, lines: string[]) =>
  [`diff --git a/${path} b/${path}`, "deleted file mode 100644", `--- a/${path}`, "+++ /dev/null",
    `@@ -1,${lines.length} +0,0 @@`, ...lines.map((line) => `-${line}`), ""].join("\n");

const file = (path: string, changeType: ChatMessageFileChangeType) => ({
  path, workspacePath: path, label: path, changeType, lineRanges: [],
});

const TURN: ChatMessage = {
  id: "msg-rename",
  role: "assistant",
  content: "",
  timestamp: 2_000,
  files: [file("pages/home.html", "created"), file("pages/index.html", "deleted")],
  commitRange: { base: "a".repeat(40), head: "b".repeat(40), source: "git", savedPaths: ["pages/home.html", "pages/index.html"] },
  metadata: { jobId: "job-rename", runId: "run-rename" },
};

describe("a change that gives a file another name", () => {
  let container: HTMLDivElement;
  let root: Root;
  let diffs: Record<string, string>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    runtimeState.runtimeReady = true;
    diffs = { "pages/home.html": created("pages/home.html", RENAMED), "pages/index.html": deleted("pages/index.html", PAGE) };
    fetchDiff.mockReset();
    fetchDiff.mockImplementation(async ({ path }: { path: string }) => ({ supported: true, diff: diffs[path] ?? "", truncated: false }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function renderRow(row: ChatMessage = TURN, chat: ChatMessage[] = [row]) {
    await act(async () => {
      root.render(
        <ChatLaterChangesContext.Provider value={conversationLaterChanges(chat)}>
          <ChatFileChangeList
            files={row.files ?? []}
            projectId="p1"
            commitRange={row.commitRange ?? null}
            messageId={row.id}
            messageTimestamp={row.timestamp}
          />
        </ChatLaterChangesContext.Provider>,
      );
    });
  }

  const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="chat-file-change-toggle-files"]');
  const words = () => toggle()?.textContent ?? "";
  const chips = () =>
    Array.from(container.querySelectorAll('[data-testid="chat-file-change-file-chip"]')).map((chip) => chip.textContent);

  it("names the file's old and new name and counts only the lines that changed, its two files one press away", async () => {
    await renderRow();
    await settle();
    expect(words()).toContain("Renamed index.html to home.html");
    expect(words()).toContain("3 lines added, 3 lines removed");
    expect(words()).not.toContain("2 files");
    expect(chips()).toEqual([]);
    expect(container.querySelector('[data-testid="chat-file-change-view-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-file-change-review"]')).not.toBeNull();

    await act(async () => toggle()?.click());
    expect(chips()).toHaveLength(2);
    expect(chips()[0]).toContain("home.html");
    expect(chips()[1]).toContain("index.html");
  });

  it("counts nothing for a file that only got another name", async () => {
    diffs["pages/home.html"] = created("pages/home.html", PAGE);
    await renderRow();
    await settle();
    expect(words()).toBe("Renamed index.html to home.html");
  });

  it("says nothing of two files while it reads what is in them", async () => {
    let answer: (() => void) | null = null;
    fetchDiff.mockImplementation(({ path }: { path: string }) =>
      new Promise((resolve) => {
        const send = () => resolve({ supported: true, diff: diffs[path], truncated: false });
        if (path === "pages/index.html") {
          answer = send;
        } else {
          send();
        }
      }));
    await renderRow();
    await settle();
    expect(toggle()?.getAttribute("aria-busy")).toBe("true");
    expect(words()).toBe("Loading…");
    expect(chips()).toEqual([]);
    await act(async () => answer?.());
    await settle();
    expect(toggle()?.getAttribute("aria-busy")).toBeNull();
    expect(words()).toContain("Renamed index.html to home.html");
  });

  it("reads as two files when they share too little, or when what is in them can't be read", async () => {
    diffs["pages/home.html"] = created("pages/home.html", ["<!doctype html>", "a", "b", "c", "d", "e", "f", "g"]);
    await renderRow();
    await settle();
    expect(words()).toContain("Edited 2 files");
    expect(chips()).toHaveLength(2);

    for (const answer of [null, { supported: false, diff: "", truncated: false }]) {
      await act(async () => root.unmount());
      root = createRoot(container);
      fetchDiff.mockImplementation(async () => answer);
      await renderRow();
      await settle();
      expect(words()).toBe("Edited 2 files");
      expect(chips()).toHaveLength(2);
    }
  });

  // Two rows that read their files at the same moment: the space answers one,
  // and tells the other that it is busy, with no diff. The row took that for a
  // file with no changed lines, and read "Edited 2 files +8".
  describe("while the space is busy", () => {
    const BUSY = { supported: true, diff: "", truncated: null, error: "Workspace is busy applying/syncing changes. Try again in a moment." };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    it("asks again, and says nothing until it knows", async () => {
      let refusals = 2;
      fetchDiff.mockImplementation(async ({ path }: { path: string }) =>
        path === "pages/index.html" && refusals-- > 0 ? BUSY : { supported: true, diff: diffs[path], truncated: false });
      await renderRow();
      await wait(100);
      expect(words()).toBe("Loading…");
      await wait(1_000);
      expect(words()).toContain("Renamed index.html to home.html");
      expect(words()).toContain("3 lines added, 3 lines removed");
    });

    it("counts no lines when it stays busy, and stops asking", async () => {
      fetchDiff.mockImplementation(async ({ path }: { path: string }) =>
        path === "pages/index.html" ? BUSY : { supported: true, diff: diffs[path], truncated: false });
      await renderRow();
      await wait(20_000);
      expect(words()).toBe("Edited 2 files");
      expect(chips()).toHaveLength(2);
      const asked = fetchDiff.mock.calls.length;
      await wait(20_000);
      expect(fetchDiff.mock.calls.length).toBe(asked);
    });
  });

  it("reads as two files while no machine runs, which has nothing to read them with", async () => {
    runtimeState.runtimeReady = false;
    await renderRow();
    await settle();
    expect(words()).toBe("Edited 2 files");
    expect(chips()).toHaveLength(2);
  });

  it("says a change of more files as it always did", async () => {
    diffs["pages/menu.html"] = created("pages/menu.html", ["<p>Menu</p>"]);
    const row = { ...TURN, files: [...TURN.files!, file("pages/menu.html", "created")] };
    await renderRow(row);
    await settle();
    expect(words()).toContain("Edited 3 files");
    expect(chips()).toHaveLength(3);
  });

  it("reads Undone once the person undid it", async () => {
    const undone: ChatMessage = {
      id: "msg-undone",
      role: "assistant",
      content: "The person undid the change from “Rename the page.”",
      timestamp: 3_000,
      metadata: {
        source: "controller",
        kind: "change_undone",
        presentation: { hidden: true },
        undoneMessageId: TURN.id,
        undoneRunId: "run-rename",
        undonePaths: ["pages/home.html", "pages/index.html"],
      },
    };
    await renderRow(TURN, [TURN, undone]);
    await settle();
    expect(words()).toBe("Undone");
  });
});
