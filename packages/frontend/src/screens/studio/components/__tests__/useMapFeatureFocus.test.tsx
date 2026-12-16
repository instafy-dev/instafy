// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { filesOwnRevisions } from "../filesVersioning";
import { mapChatStatus, useMapFeatureFocus } from "../useMapFeatureFocus";
import type { MapFeatureDetails } from "../mapFeatureSelection";

const verify = vi.hoisted(() => vi.fn());
vi.mock("../mapFeatureSelection", () => ({ verifyMapFeature: verify }));

const pick = { originId: "origin", path: "sites/port/map.config.json", proof: {
  layerId: "stops", featureId: "pin", configBlobOid: "c".repeat(40), layerBlobOid: "a".repeat(40),
} };
const details: MapFeatureDetails = {
  selection: { state: "verified", mapConfigPath: pick.path, revision: "d".repeat(40), ...pick.proof },
  label: "Pier", layerPath: "sites/port/data/stops.geojson",
};
const stale = { selection: { state: "reselect" }, label: "Select again" };

describe("a map feature in chat", () => {
  let root: Root;
  let focus: ReturnType<typeof useMapFeatureFocus>;
  function Harness({ chat, previewId, dirty }: { chat: string; previewId: string | null; dirty: string[] }) {
    focus = useMapFeatureFocus("project", chat, previewId, new Set(dirty));
    return null;
  }
  const render = (chat = "chat", previewId: string | null = "preview-1", dirty: string[] = []) =>
    act(async () => root.render(<Harness chat={chat} previewId={previewId} dirty={dirty} />));
  const select = () => act(async () => focus.change("preview-1", pick));
  const suspend = () => act(async () => focus.change("preview-1", pick, "suspend"));
  const confirm = () => act(async () => focus.change("preview-1", pick, "confirm"));
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    verify.mockReset().mockResolvedValue(details);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("distinguishes a pending tap from a stale one without showing the old name", async () => {
    const status = () => mapChatStatus("preview-1", focus.details);
    await render();
    await select();
    expect(status()).toEqual({ previewId: "preview-1", text: "In chat · Pier", needsTap: false });
    await suspend();
    expect(status()).toMatchObject({ text: "Checking place…", needsTap: false });
    verify.mockRejectedValueOnce(new Error("changed"));
    await confirm();
    expect(status()).toEqual({ previewId: "preview-1", text: "Tap again for chat", needsTap: true });
    expect(focus.details?.selection).toEqual({ state: "reselect" });
    await select();
    expect(status()).toMatchObject({ text: "In chat · Pier", needsTap: false });
    await render("chat", "preview-1", [details.layerPath!]);
    expect(status().needsTap).toBe(true);
    // No earlier tap is restored with a stashed message.
    expect(mapChatStatus("preview-1").needsTap).toBe(true);
  });

  it("suspends the target until confirmation and a fresh workspace verification both succeed", async () => {
    await render();
    await confirm();
    expect(verify).not.toHaveBeenCalled();
    await select();
    await suspend();
    expect(focus.pick).toBeUndefined();
    expect(focus.details?.selection).toEqual({ state: "reselect" });
    await act(async () => focus.change("preview-1", { ...pick }, "confirm"));
    expect(verify).toHaveBeenCalledTimes(1);
    const updated = { ...details, selection: { ...details.selection, revision: "f".repeat(40) } };
    verify.mockResolvedValueOnce(updated);
    await confirm();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(focus.details).toEqual(updated);
    await suspend();
    verify.mockRejectedValueOnce(new Error("saved layer changed"));
    await confirm();
    expect(focus.details).toEqual(stale);
    await suspend();
    await confirm();
    expect(verify).toHaveBeenCalledTimes(3);
    expect(focus.details).toEqual(stale);
  });

  it("cannot confirm a tap that never finished its first verification", async () => {
    await render();
    let finish!: (value: MapFeatureDetails) => void;
    verify.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await select();
    await suspend();
    await confirm();
    await act(async () => finish(details));
    expect(focus.details).toEqual(stale);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("does not revive a cleared, replaced or locally changed selection after a reload", async () => {
    await render();
    await select();
    await suspend();
    await act(async () => focus.clear());
    await confirm();
    expect(focus.details).toBeUndefined();
    await select();
    await suspend();
    await render("chat", "preview-1", [details.layerPath!]);
    await render();
    await confirm();
    expect(focus.details).toEqual(stale);
    await select();
    await suspend();
    const newer = { ...pick };
    await act(async () => focus.change("preview-1", newer));
    await confirm();
    expect(focus.pick).toBe(newer);
    expect(verify).toHaveBeenCalledTimes(4);
  });

  it("keeps the active resource but clears on override, pause, resource switch and chat switch", async () => {
    await render();
    await select();
    await render();
    expect(focus.details).toEqual(details);
    await act(async () => focus.clear());
    expect(focus.details).toBeUndefined();
    for (const [chat, id] of [["chat", null], ["chat", "preview-2"], ["another", "preview-1"]] as const) {
      await select();
      await render(chat, id);
      await render();
      expect(focus.details).toBeUndefined();
    }
  });

  it("ignores another preview, a late check and checks resolving after clear", async () => {
    await render();
    const deferred = () => {
      let resolve!: (value: MapFeatureDetails) => void;
      verify.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      return () => act(async () => resolve(details));
    };
    const finish = deferred();
    await select();
    expect(focus.details?.selection).toEqual({ state: "reselect" });
    await act(async () => focus.change("preview-2", null));
    expect(focus.details?.label).toBe("Checking place…");
    await act(async () => focus.change("preview-1", "reselect"));
    await finish();
    expect(focus.details).toEqual(stale);
    const late = deferred();
    await select();
    await act(async () => focus.change("preview-1", null));
    await late();
    expect(focus.details).toBeUndefined();
  });

  it("cannot revive a stale place after a reconnect supersedes an earlier verification", async () => {
    await render();
    let finish!: (value: MapFeatureDetails) => void;
    verify.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await select();
    verify.mockRejectedValueOnce(new Error("the selected layer changed"));
    await act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:controller-stream-reconnected", { detail: { projectId: "project" } }));
    });
    expect(focus.details).toEqual(stale);
    await act(async () => finish(details));
    expect(focus.details).toEqual(stale);
  });

  it.each([pick.path, details.layerPath!])("protects the draft at %s until the person reselects", async path => {
    await render();
    await select();
    await render("chat", "preview-1", ["notes.md"]);
    expect(focus.details).toEqual(details);
    await render("chat", "preview-1", [path]);
    expect(focus.details).toEqual(stale);
    await render();
    expect(focus.details).toEqual(stale);
  });

  it("rechecks peer and own commits only for this project and origin, and never revives a stale pick", async () => {
    await render();
    await select();
    const peer = (originId: string) => act(async () => {
      window.dispatchEvent(new CustomEvent("instafy:workspace-commit", {
        detail: { projectId: "project", kind: "workspace.commit", data: { originId, rev: "e".repeat(40) } },
      }));
    });
    await peer("elsewhere");
    expect(verify).toHaveBeenCalledTimes(1);
    await peer("origin");
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify.mock.calls.at(-1)?.[3]).toBe("e".repeat(40));
    expect(focus.details).toEqual(details);
    verify.mockRejectedValueOnce(new Error("changed"));
    await act(async () => filesOwnRevisions().recordCommit({
      projectId: "project", originId: "origin", rev: "f".repeat(40), parentRev: null, deletes: [], writes: [],
    }));
    expect(focus.details).toEqual(stale);
    await peer("origin");
    expect(focus.details).toEqual(stale);
    await select();
    expect(focus.details).toEqual(details);
    await act(async () => focus.change("preview-1", "invalidate"));
    expect(focus.details).toEqual(stale);
  });
});
