// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: { workspace: { files: { list: listMock } } },
}));

import { StudioDraftsProvider } from "../../../../workspace/StudioDrafts";
import { ConnectSheet } from "../ConnectSheet";
import { useConnectActions } from "../useConnectActions";
import { useConnectSheetState, type ConnectSheetController } from "../useConnectSheetState";
import { useInstalledSkillNames } from "../useInstalledSkillNames";
import { useSkillsImportFlow } from "../useSkillsImportFlow";
import { copyOf, earlierCopyOf, listedPlugin, listing, type Copy } from "./pluginCopies";

// The real hooks and the real sheet, joined as ChatPanel joins them. Only the
// space's files and the chat are made up.
const onSubmit = vi.fn<(conversationId: string | null, text: string) => Promise<unknown>>();
const showStatus = vi.fn<(message: string) => void>();
let sheet: ConnectSheetController;

function Panel({ runtimeId }: { runtimeId: string | null }) {
  sheet = useConnectSheetState();
  const installedSkills = useInstalledSkillNames({
    projectId: "project-1", runtimeId, runtimePacks: sheet.state ? [] : undefined,
  });
  const { modalProps, queueSkillImportTask } = useSkillsImportFlow({
    activeConversationId: "conversation-1", assistantEnabled: true, onSubmit, showStatus,
  });
  const actions = useConnectActions({
    page: sheet.state, installedSkills, queueSkillImportTask, close: sheet.close,
  });
  return (
    <ConnectSheet
      isOpen={sheet.state !== null}
      stage={sheet.state?.stage ?? "browse"}
      target={sheet.state?.target ?? null}
      showBack={sheet.state?.openedFromBrowse ?? false}
      skillStates={installedSkills.states}
      checkingSkills={installedSkills.loading}
      pending={modalProps.importPending}
      {...actions}
      onSelect={(connector) => { if (connector.kind === "skill") sheet.openConfirm(connector); }}
      onBack={sheet.back}
      onSetUpAgain={() => {}}
      onManageSkills={() => {}}
      onChooseAi={() => {}}
      onRetry={() => void installedSkills.refresh()}
      onClose={sheet.close}
    />
  );
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

describe("useConnectActions", () => {
  let container: HTMLDivElement;
  let root: Root;
  /** What the space has, and how long each listing takes. */
  let files: Copy;
  let delay: number;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    onSubmit.mockReset().mockResolvedValue(undefined);
    showStatus.mockReset();
    delay = 0;
    listMock.mockReset().mockImplementation(async ({ path }) => {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      return listing(files, path);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const render = async (runtimeId: string | null = "runtime-1") => act(async () => {
    root.render(<StudioDraftsProvider><Panel runtimeId={runtimeId} /></StudioDraftsProvider>);
  });
  const wait = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const press = async (testId: string) => act(async () => { find(testId)!.click(); });
  const open = async (skillName: string) => {
    await act(async () => sheet.openConfirm(listedPlugin(skillName)));
    await act(() => vi.dynamicImportSettled());
    await wait(4 * delay);
  };
  const sent = () => onSubmit.mock.calls.map(([conversationId, text]) => `${conversationId}: ${text}`);
  const line = (command: "import" | "update", skillName: string) =>
    `conversation-1: /skills ${command} ${listedPlugin(skillName).source} --name ${skillName}`;

  it("connects at once and starts setup", async () => {
    files = copyOf("freefinance");
    await render();
    await open("notion");
    delay = 1000;
    await press("connect-confirm-submit");
    expect(sent()).toEqual([`${line("import", "notion")} --start`]);
    expect(sheet.state).toBeNull();
    listMock.mockClear();
    await wait(10_000);
    expect(listMock).not.toHaveBeenCalled();
  });

  it("updates an earlier copy with one line that replaces the files and starts no setup", async () => {
    files = earlierCopyOf("notion");
    await render();
    await open("notion");
    expect(find("connect-confirm-submit")!.textContent).toBe("Update");
    delay = 300;
    await press("connect-confirm-submit");
    expect(sent()).toEqual([]);
    expect(find("connect-confirm-submit")!.getAttribute("aria-disabled")).toBe("true");
    await wait(1000);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      "conversation-1",
      `/skills update ${listedPlugin("notion").source} --name notion`,
      { expectedLaneIdle: true, requireDispatch: true },
    );
    expect(showStatus).toHaveBeenCalledExactlyOnceWith("Updating Notion.", "info", 3500, undefined);
    expect(sheet.state).toBeNull();
  });

  it.each<[string, () => Copy, string]>([
    ["changed", () => earlierCopyOf("notion", (copy) => { copy["SKILL.md"] = "e".repeat(40); }), "Studio won\u2019t replace them"],
    ["updated", () => copyOf("notion"), "is up to date"],
    ["removed", () => copyOf("freefinance"), listedPlugin("notion").plugin.description],
    ["out of reach", () => ({}), "Couldn\u2019t check the skill files"],
  ])("sends nothing for a copy that was %s after the sheet looked, and says so", async (_label, now, words) => {
    files = earlierCopyOf("notion");
    await render();
    await open("notion");
    files = now();
    await press("connect-confirm-submit");
    await wait(100);
    expect(sent()).toEqual([]);
    expect(showStatus).not.toHaveBeenCalled();
    expect(find("connect-confirm-stage")!.textContent).toContain(words);
    expect(find("connect-confirm-submit")?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("updates a second plugin while the looks after the first are running", async () => {
    files = { ...earlierCopyOf("notion"), ...earlierCopyOf("freefinance") };
    delay = 300;
    await render();
    await open("notion");
    await press("connect-confirm-submit");
    await wait(900);
    expect(sent()).toHaveLength(1);
    await open("freefinance");
    await press("connect-confirm-submit");
    const looks = listMock.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:skills-imported", { detail: { projectId: "project-1" } }));
    });
    expect(listMock.mock.calls.slice(looks).map(([{ path }]) => path)).toContain(".agents/skills");
    await wait(2000);
    expect(sent()).toEqual([line("update", "notion"), line("update", "freefinance")]);
    expect(sheet.state).toBeNull();
  });

  it("still updates when the machine wakes up meanwhile", async () => {
    files = earlierCopyOf("notion");
    delay = 300;
    await render(null);
    await wait(1500);
    await open("notion");
    await press("connect-confirm-submit");
    await wait(100);
    await render("runtime-1");
    await wait(900);
    expect(sent()).toEqual([]);
    await wait(900);
    expect(sent()).toEqual([line("update", "notion")]);
  });

  it("keeps edits found only on the newly awake machine during a delayed update", async () => {
    files = earlierCopyOf("notion");
    const local = earlierCopyOf("notion", (copy) => { copy["dashboard/board.js"] = "e".repeat(40); });
    listMock.mockImplementation(async ({ path, runtimeId }) => {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      return listing(runtimeId ? local : files, path);
    });
    await render(null);
    await open("notion");
    delay = 300;
    await press("connect-confirm-submit");
    await wait(100);
    await render("runtime-1");
    await wait(5000);
    expect(sent()).toEqual([]);
    expect(find("connect-confirm-stage")!.textContent).toContain("Studio won\u2019t replace them");
  });

  it("says what it found when the machine woke up while it looked", async () => {
    files = earlierCopyOf("notion");
    await render(null);
    await open("notion");
    files = earlierCopyOf("notion", (copy) => { copy["SKILL.md"] = "e".repeat(40); });
    delay = 300;
    await press("connect-confirm-submit");
    await wait(100);
    await render("runtime-1");
    await wait(5000);
    expect(sent()).toEqual([]);
    expect(find("connect-confirm-stage")!.textContent).toContain("Studio won\u2019t replace them");
  });

  it.each(["freefinance", "notion"])("keeps the new %s page open when a previous send finishes", async (next) => {
    files = { ...earlierCopyOf("notion"), ...earlierCopyOf("freefinance") };
    onSubmit.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 5000)));
    await render();
    await act(async () => sheet.openBrowse());
    await open("notion");
    await press("connect-confirm-submit");
    await wait(100);
    await press("connect-confirm-back");
    await open(next);
    await wait(6000);
    expect(sent()).toEqual([line("update", "notion")]);
    expect(showStatus.mock.calls.map(([message]) => message)).toEqual(["Updating Notion."]);
    expect(sheet.state?.target).toBe(listedPlugin(next));
  });

  it.each<[string, () => Promise<void>]>([
    ["Cancel", () => press("connect-confirm-cancel")],
    ["Back", () => press("connect-confirm-back")],
    ["Escape", () => act(async () => {
      find("connect-confirm-submit")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    })],
    ["Close", () => act(async () => { document.querySelector<HTMLElement>('[aria-label="Close"]')!.click(); })],
  ])("%s stops an update that is still looking", async (name, leave) => {
    files = { ...earlierCopyOf("notion"), ...earlierCopyOf("freefinance") };
    await render();
    await act(async () => sheet.openBrowse());
    await open("notion");
    delay = 1000;
    await press("connect-confirm-submit");
    await wait(100);
    await leave();
    expect(sheet.state?.stage).toBe(name === "Back" ? "browse" : undefined);
    // The next plugin's button does not wait for the look that was stopped.
    delay = 0;
    await open("freefinance");
    expect(find("connect-confirm-submit")!.getAttribute("aria-disabled")).not.toBe("true");
    await wait(5000);
    expect(sent()).toEqual([]);
    expect(showStatus).not.toHaveBeenCalled();
    await press("connect-confirm-submit");
    await wait(100);
    expect(sent()).toEqual([line("update", "freefinance")]);
  });

  it("does not take up a stopped update when the same plugin is opened again", async () => {
    files = earlierCopyOf("notion");
    await render();
    await open("notion");
    delay = 1000;
    await press("connect-confirm-submit");
    await press("connect-confirm-cancel");
    await act(async () => sheet.openConfirm(listedPlugin("notion")));
    await wait(10_000);
    expect(sent()).toEqual([]);
    expect(find("connect-confirm-submit")!.textContent).toBe("Update");
  });
});
