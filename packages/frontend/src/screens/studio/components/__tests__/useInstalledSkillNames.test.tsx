// @vitest-environment jsdom

import { createHash } from "node:crypto";
import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readMock = vi.hoisted(() => vi.fn());
const listMock = vi.hoisted(() => vi.fn());
const listAtMock = vi.hoisted(() => vi.fn());

vi.mock("../../../../sdk/instafy", () => ({
  controllerClient: {
    workspace: {
      files: {
        read: readMock,
        list: listMock,
        listAt: listAtMock,
      },
    },
  },
}));

import { useInstalledSkillNames } from "../useInstalledSkillNames";

type HookOptions = Parameters<typeof useInstalledSkillNames>[0];
type HookResult = ReturnType<typeof useInstalledSkillNames>;

function Harness({
  options,
  resultRef,
}: {
  options: HookOptions;
  resultRef: MutableRefObject<HookResult | null>;
}) {
  resultRef.current = useInstalledSkillNames(options);
  return null;
}

describe("useInstalledSkillNames", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    readMock.mockReset();
    listMock.mockReset();
    listAtMock.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function renderHook(options: HookOptions) {
    const resultRef: MutableRefObject<HookResult | null> = { current: null };
    await act(async () => {
      root.render(<Harness options={options} resultRef={resultRef} />);
    });
    return resultRef;
  }

  const folder = (name: string) => ({ name, kind: "directory", path: `.agents/skills/${name}` });
  const file = (name: string) => ({ name, kind: "file" });

  it("checks only available connector directories and requires their companion files", async () => {
    listMock.mockResolvedValueOnce([
      folder("slack"), folder("other"), folder("notion"), folder("freefinance"), file("README.md"),
    ]).mockResolvedValueOnce([file("SKILL.md"), file("notion.mjs")])
      .mockResolvedValueOnce([file("SKILL.md"), folder("client.mjs")]);

    const result = await renderHook({ projectId: "project-1", runtimeId: "runtime-1" });

    expect(listMock.mock.calls.map(([args]) => args)).toEqual([
      { projectId: "project-1", path: ".agents/skills", runtimeId: "runtime-1" },
      { projectId: "project-1", path: ".agents/skills/notion", runtimeId: "runtime-1" },
      { projectId: "project-1", path: ".agents/skills/freefinance", runtimeId: "runtime-1" },
    ]);
    expect(readMock).not.toHaveBeenCalled();
    expect([...result.current!.names]).toEqual(["notion"]);
    expect(result.current!.states.get("freefinance")).toBe("incomplete");
  });

  it("allows a first install on an empty origin without a selected machine", async () => {
    listMock.mockResolvedValueOnce([]);
    const options = { projectId: "project-1", runtimeId: null, runtimePacks: [] };
    const legacy = await renderHook(options);
    expect(legacy.current!.loading).toBe(false);
    expect(legacy.current!.states.size).toBe(0);
    listAtMock.mockResolvedValueOnce({ ok: true, entries: [] });
    const pinned = await renderHook({ ...options, versioning: { mode: "stateless", originId: "origin-1" } });
    expect(pinned.current!.loading).toBe(false);
    expect(pinned.current!.states.size).toBe(0);
    expect(readMock).not.toHaveBeenCalled();
  });

  it("blocks setup when both enabled and disabled guides exist", async () => {
    listMock.mockResolvedValueOnce([folder("notion")])
      .mockResolvedValueOnce([file("SKILL.md"), file("notion.mjs"), file("SKILL.disabled.md")]);
    const result = await renderHook({ projectId: "project-1", runtimeId: null });
    expect(result.current!.states.get("notion")).toBe("conflict");
    expect(result.current!.names.has("notion")).toBe(false);
    expect(readMock).not.toHaveBeenCalled();
  });

  it("protects loose companions in folders that lack both instruction files", async () => {
    listMock.mockResolvedValueOnce([folder("freefinance")]).mockResolvedValueOnce([file("client.mjs")]);
    const result = await renderHook({ projectId: "project-1", runtimeId: null });
    expect(result.current!.states.get("freefinance")).toBe("conflict");
    expect(readMock).not.toHaveBeenCalled();
    listMock.mockResolvedValueOnce([folder("freefinance")]).mockResolvedValueOnce([]);
    await act(async () => result.current!.refresh());
    expect(result.current!.states.has("freefinance")).toBe(false);
  });

  it("checks only overlapping packs while Connect is open, once per set of names", async () => {
    const options = { projectId: "project-1", runtimeId: "runtime-1" };
    const pack = { name: "interactive-map", version: "1", title: "Map", summary: null };
    const remoteOnly = { ...pack, name: "remote-only" };
    listMock.mockResolvedValue([folder(pack.name), folder("other")]);
    const body = "# Map\n";
    const hash = createHash("sha256").update(body).digest("hex");
    readMock.mockResolvedValue({ contentText: `<!-- instafy:managed-skill sha256:${hash} -->\n${body}` });
    vi.stubGlobal("crypto", {
      subtle: { digest: async (_algorithm: string, bytes: Uint8Array) => createHash("sha256").update(bytes).digest() },
    });

    await renderHook(options);
    expect(readMock).not.toHaveBeenCalled();
    const opened = await renderHook({ ...options, runtimePacks: [pack, remoteOnly] });
    expect(opened.current!.includedPacks).toEqual([pack, remoteOnly]);
    expect(readMock.mock.calls).toEqual([[{ ...options, path: ".agents/skills/interactive-map/SKILL.md" }]]);

    // Polls can reorder the packs and change metadata without a workspace read.
    const updated = { ...pack, version: "2" };
    const polled = await renderHook({ ...options, runtimePacks: [{ ...remoteOnly }, updated] });
    expect(polled.current!.includedPacks).toEqual([remoteOnly, updated]);
    const closed = await renderHook(options);
    expect(closed.current!.includedPacks).toEqual([]);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(readMock).toHaveBeenCalledTimes(1);

    // An edited copy still has the marker, but its hash no longer matches.
    readMock.mockResolvedValue({ contentText: `<!-- instafy:managed-skill sha256:${hash} -->\nEdited` });
    const reopened = await renderHook({ ...options, runtimePacks: [updated, remoteOnly] });
    expect(reopened.current!.includedPacks).toEqual([remoteOnly]);
    expect(readMock).toHaveBeenCalledTimes(2);
  });

  it("does not advertise a pack over a space's own skill or an unreadable copy", async () => {
    const runtimePacks = ["custom", "unreadable"].map((name) => ({ name, version: "1", title: null, summary: null }));
    listMock.mockResolvedValue([folder("custom"), folder("unreadable")]);
    readMock.mockResolvedValueOnce({ contentText: "# Custom" }).mockRejectedValueOnce(new Error("not found"));
    const result = await renderHook({ projectId: "project-1", runtimeId: null, runtimePacks });
    expect(result.current!.includedPacks).toEqual([]);
    expect(result.current!.loading).toBe(false);
  });

  it("checks a nested AR entry point by listing its folder, including from a pinned origin", async () => {
    listAtMock.mockResolvedValueOnce({ ok: true, entries: [folder("instafy-ar")] })
      .mockResolvedValueOnce({ ok: true, entries: [file("SKILL.md"), folder("scripts")] })
      .mockResolvedValueOnce({ ok: true, entries: [file("ar.mjs")] });
    const result = await renderHook({
      projectId: "project-1", runtimeId: "runtime-1", versioning: { mode: "stateless", originId: "origin-1" },
    });
    expect(listAtMock).toHaveBeenLastCalledWith({
      projectId: "project-1", path: ".agents/skills/instafy-ar/scripts", routing: "default", originId: "origin-1",
    });
    expect(result.current!.states.get("instafy-ar")).toBe("installed");
    expect(readMock).not.toHaveBeenCalled();
    listAtMock.mockResolvedValueOnce({ ok: true, entries: [folder("instafy-ar")] })
      .mockResolvedValueOnce({ ok: true, entries: [file("SKILL.md"), file("scripts")] });
    await act(async () => result.current!.refresh());
    expect(result.current!.states.get("instafy-ar")).toBe("incomplete");
    expect(result.current!.names.size).toBe(0);
    expect(listAtMock).toHaveBeenCalledTimes(5);
  });

  it("never treats a file that blocks an install or included pack as an empty folder", async () => {
    listMock.mockResolvedValueOnce([file("notion"), file("interactive-map")]);
    const result = await renderHook({
      projectId: "project-1", runtimeId: null,
      runtimePacks: [{ name: "interactive-map", version: "1", title: null, summary: null }],
    });
    expect(result.current!.states.get("notion")).toBe("conflict");
    expect(result.current!.includedPacks).toEqual([]);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(readMock).not.toHaveBeenCalled();
  });

  it("keeps a failed check distinct from an absent skill", async () => {
    listMock.mockResolvedValueOnce(null);
    const result = await renderHook({ projectId: "project-1", runtimeId: null });
    expect(result.current!.names.size).toBe(0);
    expect(result.current!.states.get("notion")).toBe("unavailable");

    listMock.mockResolvedValueOnce([folder("freefinance"), folder("notion")])
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
    await act(async () => result.current!.refresh());
    expect(result.current!.states.get("notion")).toBe("unavailable");
    expect(result.current!.states.has("freefinance")).toBe(false);
  });

  it("ignores legacy origin metadata but refreshes Connect when the pinned Desktop origin changes", async () => {
    const options = { projectId: "project", runtimeId: "runtime", runtimePacks: [] };
    listMock.mockResolvedValueOnce([]);
    await renderHook(options);
    await renderHook({ ...options, versioning: { mode: "legacy", originId: "metadata" } });
    expect(listMock).toHaveBeenCalledOnce();

    listAtMock.mockResolvedValueOnce({ ok: true, entries: [folder("notion")] })
      .mockResolvedValueOnce({ ok: true, entries: [file("SKILL.md"), file("notion.mjs")] })
      .mockResolvedValueOnce({ ok: true, entries: [] });
    const first = await renderHook({ ...options, versioning: { mode: "desktop", originId: "a" } });
    expect(first.current!.names.has("notion")).toBe(true);
    const second = await renderHook({ ...options, versioning: { mode: "desktop", originId: "b" } });
    expect(second.current!.names.size).toBe(0);
    expect(listAtMock.mock.calls.map(([args]) => args.originId)).toEqual(["a", "a", "b"]);
  });

  it("uses the same pinned origin as Skills and recognizes a re-enabled skill", async () => {
    listAtMock.mockResolvedValueOnce({ ok: true, entries: [folder("freefinance")] })
      .mockResolvedValueOnce({ ok: true, entries: [file("SKILL.disabled.md"), file("client.mjs")] });
    const result = await renderHook({
      projectId: "project-1", runtimeId: "runtime-1", versioning: { mode: "stateless", originId: "origin-1" },
    });
    expect(listMock).not.toHaveBeenCalled();
    expect(result.current!.names.size).toBe(0);
    expect(result.current!.states.get("freefinance")).toBe("disabled");
    expect(listAtMock).toHaveBeenLastCalledWith({
      projectId: "project-1", path: ".agents/skills/freefinance", routing: "default", originId: "origin-1",
    });
    listAtMock.mockResolvedValueOnce({ ok: true, entries: [folder("freefinance")] })
      .mockResolvedValueOnce({ ok: true, entries: [file("SKILL.md"), file("client.mjs")] });
    await act(async () => result.current!.refresh());
    expect([...result.current!.names]).toEqual(["freefinance"]);
    expect(result.current!.states.get("freefinance")).toBe("installed");
  });

  it("drops the previous project's results while a folder check is in flight", async () => {
    let finish!: (entries: unknown[]) => void;
    listMock.mockResolvedValueOnce([folder("notion")])
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce([]);
    const previous = await renderHook({ projectId: "project-1", runtimeId: null });
    expect(previous.current!.loading).toBe(true);
    const result = await renderHook({ projectId: "project-2", runtimeId: null });
    await act(async () => finish([file("SKILL.md"), file("notion.mjs")]));
    expect(result.current!.loading).toBe(false);
    expect(result.current!.states.size).toBe(0);
    expect(result.current!.includedPacks).toEqual([]);
  });

  it.each([
    { projectId: null, label: "null" },
    { projectId: "", label: "empty" },
    { projectId: "   ", label: "whitespace" },
  ])("performs no request for a $label project id", async ({ projectId }) => {
    const result = await renderHook({ projectId, runtimeId: "runtime-1" });
    await act(async () => {
      await result.current!.refresh();
    });
    expect(listMock).not.toHaveBeenCalled();
    expect(result.current!.names.size).toBe(0);
  });
});
