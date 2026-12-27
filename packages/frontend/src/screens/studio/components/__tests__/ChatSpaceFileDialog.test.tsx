// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerFilePreparations } from "../../../../features/filePreparation";
import { SPATIAL_SCAN_MODULE } from "../../../../features/spatial/spatialFeatureModule";
import { ChatSpaceFileDialog } from "../ChatSpaceFileDialog";
import type { FilesVersioning } from "../filesVersioning";

const save = vi.hoisted(() => vi.fn());
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: { save: { changes: save } } } }));
vi.mock("../../../../components/aria/StudioModal", () => ({
  StudioDialogModal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));

describe("adding a file to space history from chat", () => {
  let root: Root;
  let container: HTMLDivElement;
  const onClose = vi.fn();
  const onUse = vi.fn();
  const versioning = { mode: "stateless", originId: "pinned" } as const;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    save.mockReset().mockImplementation(({ files }) => ({ ok: true, saved: [files[0].path] }));
    onClose.mockReset();
    onUse.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    registerFilePreparations([]);
    vi.unstubAllGlobals();
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function render(target: FilesVersioning | null = versioning, projectId = "space", writable = true) {
    await act(async () => root.render(<ChatSpaceFileDialog projectId={projectId} versioning={target}
      onClose={onClose} onUse={writable ? onUse : undefined} />));
  }
  async function choose(name = "Room.spz", size = 1024) {
    const arrayBuffer = vi.fn().mockResolvedValue(Uint8Array.of(0, 255).buffer);
    await act(async () => {
      const input = container.querySelector("input")!;
      Object.defineProperty(input, "files", { configurable: true, value: [{ name, size, arrayBuffer }] });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return arrayBuffer;
  }
  const button = (label: string) => Array.from(container.querySelectorAll("button")).find(el => el.textContent === label)!;
  const click = async (label: string) => act(async () => button(label).click());

  it("explains history, leaves the file unread until consent and allows cancellation", async () => {
    await render();
    expect(button("Save to space").disabled).toBe(true);
    const read = await choose("Floor plan.pdf", 1024 * 1024);
    expect(container.textContent).toContain("Floor plan.pdf");
    expect(container.textContent).toContain("1.0 MB");
    expect(container.textContent).toContain("Everyone with access to this space can see the file and its history");
    expect(container.textContent).toContain("without sending");
    await click("Cancel");
    expect(onClose).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(onUse).not.toHaveBeenCalled();
  });

  it.each(["spz", "splat"])("writes one new binary .%s file on the original origin and returns a safe reference", async extension => {
    await render();
    const read = await choose("My [room]`\n@all." + extension.toUpperCase(), 20 * 1024 * 1024);
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      const confirm = button("Save to space");
      confirm.click();
      confirm.click();
    });
    const path = onUse.mock.calls[0][0];
    expect(path).toMatch(new RegExp(`^uploads/My-room-all-[a-f0-9]{8}\\.${extension}$`));
    expect(save).toHaveBeenCalledExactlyOnceWith({
      projectId: "space", originId: "pinned", files: [{ path, bytes: Uint8Array.of(0, 255), encoding: "binary" }],
      expected: { [path]: null },
    });
    expect(onUse).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["room.ply", 0], ["room.spz", 20 * 1024 * 1024 + 1], ["../room.glb", 10],
    [".env.txt", 10], ["script.js", 10], ["auth.json", 10],
  ] as const)("refuses %s (%i bytes) without reading or retaining a previous selection", async (name, size) => {
    await render();
    await choose();
    const read = await choose(name, size);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(button("Save to space").disabled).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  function enablePreparation() {
    const workers: Worker[] = [];
    vi.stubGlobal("Worker", class {
      constructor() { workers.push(this as unknown as Worker); }
      terminate = vi.fn();
      postMessage = vi.fn();
    });
    registerFilePreparations(SPATIAL_SCAN_MODULE.filePreparations!);
    return workers;
  }

  async function reply(worker: Worker, data: unknown) {
    await act(async () => worker.onmessage?.call(worker, new MessageEvent("message", { data })));
  }

  it("prepares on demand and saves only the approved smaller copy", async () => {
    const workers = enablePreparation();
    await render();
    const read = await choose("Room.SPLAT", 45 * 1024 * 1024);
    expect(container.textContent).toContain("Some detail may be lost");
    expect(workers).toHaveLength(0);
    expect(button("Save to space")).toBeUndefined();
    await click("Make smaller copy");
    expect(workers[0].postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Room.SPLAT" }));
    await reply(workers[0], { progress: 25 });
    expect(container.querySelector("[aria-valuenow]")?.getAttribute("aria-valuenow")).toBe("25");
    expect(button("Change file").disabled).toBe(true);
    const file = new File(["copy"], "Room.spz");
    Object.defineProperty(file, "arrayBuffer", { value: vi.fn().mockResolvedValue(Uint8Array.of(7, 9).buffer) });
    await reply(workers[0], { file });
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Room.SPLAT");
    const path = container.querySelector('[role="status"] bdi')?.textContent;
    expect(path).toMatch(/^uploads\/Room-[a-f0-9]{8}\.spz$/);
    expect(save).not.toHaveBeenCalled();
    expect(onUse).not.toHaveBeenCalled();
    await click("Save to space");
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      projectId: "space", originId: "pinned", files: [{ path, bytes: Uint8Array.of(7, 9), encoding: "binary" }],
      expected: { [path!]: null },
    });
    expect(onUse).toHaveBeenCalledExactlyOnceWith(path);
  });

  it("never converts a hidden or oversized source and rejects unsupported output", async () => {
    await render();
    const size = 21 * 1024 * 1024;
    await choose("sample.splat", size);
    expect(button("Make smaller copy")).toBeUndefined();
    const workers = enablePreparation();
    for (const [name, bytes] of [[".hidden.splat", size], ["../room.splat", size], ["room.splat", 64 * 1024 * 1024 + 1]] as const) {
      await choose(name, bytes);
      expect(button("Make smaller copy")).toBeUndefined();
      expect(button("Save to space").disabled).toBe(true);
    }
    await choose("sample.splat", size);
    await click("Make smaller copy");
    await reply(workers[0], { file: new File(["x"], "script.js") });
    expect(container.textContent).toContain("can’t be saved");
    expect(button("Save to space")).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("cancels the worker on request, access loss or unmount and discards late results", async () => {
    const workers = enablePreparation();
    await render();
    await choose("sample.splat", 21 * 1024 * 1024);
    await click("Make smaller copy");
    await click("Cancel");
    expect(onClose).not.toHaveBeenCalled();
    await click("Make smaller copy");
    await reply(workers[0], { file: new File(["old"], "old.spz") });
    await render(null);
    await reply(workers[1], { file: new File(["late"], "late.spz") });
    await render();
    await click("Make smaller copy");
    await reply(workers[2], { error: "Choose a classic export." });
    expect(container.textContent).toContain("Choose a classic export.");
    await click("Make smaller copy");
    await act(async () => root.render(null));
    expect(workers).toHaveLength(4);
    workers.forEach(worker => expect(worker.terminate).toHaveBeenCalledOnce());
    expect(save).not.toHaveBeenCalled();
    expect(onUse).not.toHaveBeenCalled();
  });

  it("does not retarget a file after space, origin, mode or access changes", async () => {
    await render();
    await choose();
    await render(versioning, "another");
    expect(button("Save to space").disabled).toBe(true);
    await render({ ...versioning, originId: "another" });
    expect(button("Save to space").disabled).toBe(true);
    await render({ ...versioning, mode: "desktop" });
    expect(button("Save to space").disabled).toBe(true);
    await render(versioning, "space", false);
    expect(button("Save to space").disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it("stops a read on access loss and does not append a late save to another draft", async () => {
    await render();
    const read = await choose("floor.ply");
    let finish!: (result: unknown) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click("Save to space");
    expect(button("Cancel").disabled).toBe(true);
    await render(null);
    await act(async () => finish(Uint8Array.of(1).buffer));
    expect(save).not.toHaveBeenCalled();

    await render();
    save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click("Save to space");
    await act(async () => root.render(null));
    await act(async () => finish({ ok: true, saved: [save.mock.calls[0][0].files[0].path] }));
    expect(onUse).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("recovers from a read failure without exposing the underlying error", async () => {
    await render();
    const read = await choose("plan.pdf");
    read.mockRejectedValueOnce(new Error("Local device path"));
    await click("Save to space");
    expect(container.textContent).toContain("Choose it again");
    expect(container.textContent).not.toContain("Local device path");
    expect(save).not.toHaveBeenCalled();
    await choose("other.pdf");
    await click("Save to space");
    expect(onUse).toHaveBeenCalledOnce();
  });

  it("adds a reference only on confirmed save and retries with the same create-only path", async () => {
    await render();
    await choose("report.csv");
    save.mockResolvedValueOnce({ ok: false, error: { code: "ignored_path" } })
      .mockResolvedValueOnce({ ok: true, saved: [] });
    await click("Save to space");
    expect(container.textContent).toContain(".gitignore");
    await click("Save to space");
    expect(container.textContent).toContain("Check the uploads folder");
    expect(onUse).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await click("Save to space");
    expect(save.mock.calls[2][0].expected).toEqual(save.mock.calls[0][0].expected);
    expect(onUse).toHaveBeenCalledOnce();
  });
});
