// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialConversation } from "../../../../conversations/conversationState";
import { draftModelScope, useModelPartFocus } from "../useModelPartFocus";
import { filesOwnRevisions } from "../filesVersioning";

const verify = vi.hoisted(() => vi.fn());
vi.mock("../modelVersionHistory", () => ({ verifiedModelRevision: verify }));
const path = "table.glb";
const pick = { path, originId: "origin", blobOid: "d".repeat(40), part: { nodeIndex: 1, label: "Pedestal" } };
const rev = "c".repeat(40);
const verified = { state: "verified", nodeIndex: 1, blobOid: pick.blobOid, revision: rev };

it("limits first-message picks to a new local chat, including while typing", () => {
  const local = createInitialConversation({ localId: "draft" });
  const key = draftModelScope("user/project/draft", local);
  expect(key).toBeTruthy();
  expect(draftModelScope("user/project/draft", { ...local, draft: "Make this orange" })).toBe(key);
  expect(draftModelScope("other/project/draft", local)).not.toBe(key);
  expect(draftModelScope("user/project/draft", { ...local, createdAt: local.createdAt + 1 })).not.toBe(key);
  expect(draftModelScope(null, local)).toBeNull();
  expect(draftModelScope("scope", null)).toBeNull();
  for (const change of [
    { controllerId: "saved" }, { remoteSummaryPending: true }, { hasRemoteMessages: true },
    { lifecycleStatus: "hidden" as const }, { lifecycleStatus: "deleted" as const },
    { pendingRunIds: ["run"] }, { startedByOther: true }, { parentConversationId: "parent" },
  ]) expect(draftModelScope("scope", { ...local, ...change })).toBeNull();
});

describe("useModelPartFocus", () => {
  let root: Root;
  let focus: ReturnType<typeof useModelPartFocus>;
  function View({ chat, active }: { chat: string; active: string | null }) {
    focus = useModelPartFocus("project", chat, active, new Set());
    return null;
  }
  async function render(active: string | null = path, chat = "chat") {
    await act(async () => root.render(<View chat={chat} active={active} />));
  }
  async function select(nodeIndex = 1) {
    await act(async () => focus.viewer!.change(path, { ...pick, part: { ...pick.part, nodeIndex } }));
  }
  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    verify.mockReset().mockResolvedValue(rev);
    root = createRoot(document.createElement("div"));
    await render();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  it("uses the rendered blob and node in the original GLB and never transfers to another resource or chat", async () => {
    await select();
    expect(verify).toHaveBeenCalledWith({ path, projectId: "project", originId: "origin" }, pick.blobOid, expect.any(AbortSignal));
    expect(focus.target).toEqual({ path, details: { selection: verified, label: "Pedestal" } });
    await render();
    expect(focus.viewer?.pick).toEqual(pick);
    for (const active of [null, "other.glb", "table.usdz"]) {
      await render(active);
      expect(focus.target).toBeUndefined();
      if (active !== "other.glb") expect(focus.viewer).toBeUndefined();
      await render();
      expect(focus.target).toBeUndefined();
      await select();
    }
    await render(path, "other");
    expect(focus.target).toBeUndefined();
  });

  it("suspends a pending check and does not restore an earlier part after another click", async () => {
    let finish!: (value: string) => void;
    verify.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await select();
    expect(focus.target?.details.selection).toEqual({ state: "reselect" });
    await select(0);
    await act(async () => finish(rev));
    expect(focus.target?.details.selection).toEqual({ ...verified, nodeIndex: 0 });
    await act(async () => focus.clear());
    expect(focus.target).toBeUndefined();
  });

  it("rechecks commits on this origin, clearing the highlight and requiring fresh input after a mismatch", async () => {
    await select();
    verify.mockRejectedValueOnce(new Error("changed"));
    const commit = (originId: string) => act(async () => filesOwnRevisions().recordCommit({
      projectId: "project", originId, rev: "e".repeat(40), parentRev: rev, deletes: [], writes: [],
    }));
    await commit("other");
    expect(focus.target?.details.selection).toEqual(verified);
    await commit("origin");
    expect(focus.viewer?.pick).toBeUndefined();
    expect(focus.target?.details).toEqual({ selection: { state: "reselect" }, label: "Select again" });
    await commit("origin");
    expect(verify).toHaveBeenCalledTimes(2);
    await select();
    expect(focus.target?.details.selection).toEqual(verified);
  });

  it("hides an unverified part on reconnect, then requires a new pick if the source changed", async () => {
    const reconnect = (projectId: string) => act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected", { detail: { projectId } }));
    });
    await select();
    await reconnect("another");
    expect(verify).toHaveBeenCalledTimes(1);
    let finish!: (value: string) => void;
    verify.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await reconnect("project");
    expect(focus.target?.details).toEqual({ selection: { state: "reselect" }, label: "Checking part…" });
    expect(focus.viewer?.partFocus.prompt).toBe("checking");
    await act(async () => finish("f".repeat(40)));
    expect(focus.viewer?.partFocus.prompt).toBeUndefined();
    expect(focus.target?.details.selection).toEqual({ ...verified, revision: "f".repeat(40) });
    verify.mockRejectedValueOnce(new Error("source was replaced"));
    await reconnect("project");
    expect(focus.viewer?.pick).toBeUndefined();
    expect(focus.target?.details.label).toBe("Select again");
    expect(focus.viewer?.partFocus.prompt).toBe("reselect");
    await reconnect("project");
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it("rechecks a suspended selection on visible resume and after coming back online", async () => {
    await select();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const resume = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    try {
      await resume();
      expect(verify).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      await resume();
      expect(verify).toHaveBeenCalledTimes(2);
      expect(focus.target?.details.selection).toEqual(verified);
      online.mockReturnValue(false);
      await resume();
      expect(verify).toHaveBeenCalledTimes(2);
      online.mockReturnValue(true);
      verify.mockRejectedValueOnce(new Error("changed while offline"));
      await act(async () => { window.dispatchEvent(new Event("online")); });
      expect(focus.target?.details.label).toBe("Select again");
      await resume();
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      visibility.mockRestore();
      online.mockRestore();
    }
  });

  it.each([-1, 1.5, 2048])("requires a fresh pick for an invalid index %s", async index => {
    await select(index);
    expect(focus.target?.details.selection).toEqual({ state: "reselect" });
    expect(focus.viewer?.pick).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });
});
