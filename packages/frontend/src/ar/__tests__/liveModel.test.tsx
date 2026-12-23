// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ARWorkspace, { type ModelRefresh } from "../ARWorkspace";
import { mountView } from "../modelScene";
import { readModel } from "../modelFile";
import { gitBlobOid } from "../../utils/gitBlobOid";
import { triangle } from "./triangle";

const camera = { target: [0.2, 0, 0], offset: [1, 0, 2] };
vi.mock("../modelScene", async original => ({
  ...await original<typeof import("../modelScene")>(),
  mountView: vi.fn(() => ({
    update: () => "1 × 1 × 1", dispose: vi.fn(), reset: vi.fn(), captureCamera: () => camera,
    setPartPicker: vi.fn(), selectPart: vi.fn(),
  })),
}));
vi.mock("../modelFile", async original => ({
  ...await original<typeof import("../modelFile")>(), readModel: vi.fn(),
}));
const first = triangle();
const second = triangle({ nodes: [{ mesh: 0, extras: { note: "Taller" } }] });
const third = triangle({ nodes: [{ mesh: 0, extras: { note: "Wider" } }] });
vi.mock("../../utils/gitBlobOid", () => ({
  gitBlobOid: vi.fn(async (bytes: Uint8Array) => bytes === first ? "a" : bytes === second ? "b" : "c"),
}));

let host: HTMLDivElement;
let root: Root;
const onEditorState = vi.fn();
const onTransform = vi.fn();
const refresh = (id: string, signal = new AbortController().signal): ModelRefresh => ({
  signal, blobOid: id, getUrl: vi.fn(async () => id),
});
async function render(update?: ModelRefresh, comparing = false) {
  await act(async () => root.render(<ARWorkspace source={{ format: "glb", url: "a" }} refresh={update}
    comparing={comparing} onEditorState={onEditorState} onTransform={onTransform} />));
}
async function note(value: string) {
  const options = host.querySelector<HTMLButtonElement>('button[aria-label="More model options"]')!;
  if (options.getAttribute("aria-expanded") !== "true") await act(async () => options.click());
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Model note"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.mocked(readModel).mockReset().mockImplementation(async url => url === "a" ? first : url === "b" ? second : third);
  await render();
  expect(onEditorState).toHaveBeenLastCalledWith({ blobOid: "a", byteLength: first.byteLength, dirty: false, busy: false });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps the mounted canvas and passes the camera to the new scene", async () => {
  const canvas = host.querySelector("canvas");
  await render(refresh("b"));
  expect(host.querySelector("canvas")).toBe(canvas);
  expect(host.textContent).toContain("Taller");
  expect(mountView).toHaveBeenLastCalledWith(canvas, expect.anything(), camera);
  expect(onTransform).toHaveBeenLastCalledWith({ blobOid: "b", scalePercent: 100, yaw: 0 });
  expect(onEditorState).toHaveBeenLastCalledWith({ blobOid: "b", byteLength: second.byteLength, dirty: false, busy: false });
});

it("keeps a pick through an unrelated save and restores only the camera when the GLB changes", async () => {
  const part = { nodeIndex: 0, label: "Part 1" };
  const onPick = vi.fn();
  // Keep the old selection in props until the parent learns of the change.
  const show = (refresh?: ModelRefresh) => act(async () => root.render(
    <ARWorkspace source={{ format: "glb", url: "a" }} refresh={refresh} selectedPart={part}
      selectedPartBlobOid="a" onPickPart={onPick} onEditorState={onEditorState} />,
  ));
  await show();
  const menu = host.querySelector<HTMLSelectElement>('select[aria-label="Model part"]')!;
  const original = vi.mocked(mountView).mock.results[0].value;
  const oldPick = vi.mocked(original.setPartPicker).mock.calls.at(-1)![0]!;
  expect(menu.value).toBe("0");
  expect(original.selectPart).toHaveBeenLastCalledWith(0);
  const unrelated = refresh("a");
  await show(unrelated);
  expect(unrelated.getUrl).not.toHaveBeenCalled();
  expect(mountView).toHaveBeenCalledOnce();
  expect(menu.value).toBe("0");
  expect(original.reset).not.toHaveBeenCalled();
  await show(refresh("b"));
  expect(mountView).toHaveBeenLastCalledWith(host.querySelector("canvas"), expect.anything(), camera);
  const replacement = vi.mocked(mountView).mock.results[1].value;
  expect(replacement.selectPart).toHaveBeenCalledExactlyOnceWith(null);
  expect(menu.selectedOptions[0].label).toBe("Select again");
  expect(host.querySelector('[aria-label="Clear selected part"]')).toBeNull();
  expect(menu.selectedOptions[0].disabled).toBe(true);
  oldPick(part);
  expect(onPick).not.toHaveBeenCalled();
  vi.mocked(replacement.setPartPicker).mock.calls.at(-1)![0]!(part);
  expect(onPick).toHaveBeenCalledExactlyOnceWith(part, "b");
});

it.each(["plinth.glb", "plinth-teal.glb"])("downloads %s by its saved name without interrupting the verified chat selection", async name => {
  const part = { nodeIndex: 0, label: "Part 1" };
  await act(async () => root.render(
    <ARWorkspace source={{ format: "glb", url: "a", path: `models/${name}` }} onPickPart={vi.fn()} selectedPart={part}
      selectedPartBlobOid="a" onEditorState={onEditorState} />,
  ));
  const menu = host.querySelector<HTMLSelectElement>('select[aria-label="Model part"]')!;
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Download GLB"]')!;
  expect(menu.value).toBe("0");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const createUrl = vi.fn(() => "blob:local");
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = createUrl;
    static revokeObjectURL = vi.fn();
  });
  vi.useFakeTimers();
  try {
    onEditorState.mockClear();
    act(() => button.click());
    await act(async () => {});
    expect(click).toHaveBeenCalledOnce();
    expect(click.mock.contexts[0]).toMatchObject({ download: name });
    // Even a transient null or busy notification discards the parent's pick.
    expect(onEditorState).not.toHaveBeenCalled();
    expect(menu.value).toBe("0");

    createUrl.mockImplementationOnce(() => { throw new Error("Export failed"); });
    act(() => button.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not export this model.");
    expect(click).toHaveBeenCalledOnce();
    expect(onEditorState).not.toHaveBeenCalled();
    expect(menu.value).toBe("0");
  } finally {
    vi.advanceTimersByTime(30_000);
    vi.useRealTimers();
    click.mockRestore();
  }
});

it("keeps a stale chat target distinct from choosing the whole model, even after a missed tap", async () => {
  const onPick = vi.fn();
  const show = (required: boolean, prompt?: "checking" | "reselect") => act(async () => root.render(
    <ARWorkspace source={{ format: "glb", url: "a" }} onPickPart={onPick} partFocus={{ required, prompt }} />,
  ));
  await show(false, "checking");
  const menu = host.querySelector<HTMLSelectElement>('select[aria-label="Model part"]')!;
  expect(menu.selectedOptions[0].label).toBe("Checking part…");
  await show(false, "reselect");
  expect(menu.selectedOptions[0].label).toBe("Select again");
  const view = vi.mocked(mountView).mock.results[0].value;
  vi.mocked(view.setPartPicker).mock.calls.at(-1)![0]!(null);
  expect(onPick).not.toHaveBeenCalled();
  expect(menu.value).not.toBe("");
  await act(async () => {
    menu.value = "";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(onPick).toHaveBeenCalledExactlyOnceWith(null, "a");
  await show(false);
  expect(menu.selectedOptions[0].label).toBe("Whole model");
  await show(true);
  expect(menu.selectedOptions[0].label).toBe("Select again");
  expect(menu.textContent).not.toContain("Whole model");
  await note("A local note");
  expect(host.textContent).toContain("Clear your note in More model options to select a part.");
  await note("");
  expect(mountView).toHaveBeenCalledOnce();
});

it("keeps the selected option in place for keyboard navigation while verification is pending", async () => {
  const onPick = vi.fn();
  await act(async () => root.render(<ARWorkspace source={{ format: "glb", url: "a" }}
    partFocus={{ required: true, prompt: "checking" }} onPickPart={onPick}
    selectedPart={{ nodeIndex: 0, label: "Part 1" }} selectedPartBlobOid="a" />));
  const menu = host.querySelector<HTMLSelectElement>('select[aria-label="Model part"]')!;
  expect(host.querySelector('[aria-label="Clear selected part"]')).toBeNull();
  expect(menu.value).toBe("0");
  expect(document.getElementById(menu.getAttribute("aria-describedby")!)?.textContent).toContain("Checking this part");
  expect([...menu.options].map(option => option.label)).toEqual(["Clear selection", "Part 1"]);
  await act(async () => {
    menu.value = "";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(onPick).toHaveBeenCalledExactlyOnceWith(null, "a");
});

it("waits for comparison to close and uses only the latest of two changes", async () => {
  const b = refresh("b"), c = refresh("c");
  await render(b, true);
  await render(c, true);
  expect(b.getUrl).not.toHaveBeenCalled();
  expect(c.getUrl).not.toHaveBeenCalled();
  await render(c);
  expect(host.textContent).toContain("Wider");
  expect(readModel).toHaveBeenCalledTimes(2);
});

it("protects a new local note while reading and catches up after it is cleared", async () => {
  let finish!: (bytes: Uint8Array<ArrayBuffer>) => void;
  vi.mocked(readModel).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(refresh("b"));
  expect(host.textContent).toContain("Updating model");
  await note("Keep this note");
  await act(async () => finish(second));
  expect(onEditorState).toHaveBeenLastCalledWith({ blobOid: "a", byteLength: first.byteLength, dirty: true, busy: false });
  expect(host.textContent).toContain("newer version");
  expect(host.textContent).not.toContain("Taller");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Model note"]')?.value).toBe("Keep this note");
  await note("");
  expect(host.textContent).toContain("Taller");
});

it("does not claim the model changed when the listing is inconclusive", async () => {
  const check = { ...refresh("a"), blobOid: null, onVerified: vi.fn() };
  await note("Still editing");
  await render(check);
  expect(host.textContent).not.toContain("newer version");
  expect(host.textContent).toContain("check for updates");
  expect(check.getUrl).not.toHaveBeenCalled();
  expect(check.onVerified).not.toHaveBeenCalled();
  await note("");
  expect(check.getUrl).toHaveBeenCalledOnce();
  expect(check.onVerified).toHaveBeenCalledOnce();
  expect(mountView).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Updating model");
});

it("retains the editor and offers retry if it cannot verify a recovered file", async () => {
  const request = { ...refresh("b"), onVerified: vi.fn() };
  vi.mocked(gitBlobOid).mockResolvedValueOnce(null);
  await render(request);
  expect(host.textContent).toContain("Couldn’t update");
  expect(host.textContent).not.toContain("Taller");
  expect(request.onVerified).not.toHaveBeenCalled();
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Try again")!.click());
  expect(host.textContent).toContain("Taller");
  expect(request.onVerified).toHaveBeenCalledOnce();
});

it("ignores an aborted revision even when the file reader resolves later", async () => {
  const controller = new AbortController();
  let finish!: (bytes: Uint8Array<ArrayBuffer>) => void;
  vi.mocked(readModel).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(refresh("b", controller.signal));
  await act(async () => { controller.abort(); finish(second); });
  expect(mountView).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain("Updating model");
  expect(host.textContent).not.toContain("Taller");
});

it.each(["other bytes", "unreadable file", "invalid model"])("keeps the last good view and retries after %s", async reason => {
  const b = refresh("b");
  if (reason === "other bytes") vi.mocked(readModel).mockResolvedValueOnce(third);
  if (reason === "unreadable file") vi.mocked(readModel).mockRejectedValueOnce(new Error("unavailable"));
  if (reason === "invalid model") vi.mocked(readModel).mockResolvedValueOnce(new Uint8Array(24));
  await render(b);
  expect(mountView).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("Couldn’t update");
  const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "Try again")!;
  await act(async () => retry.click());
  expect(host.textContent).toContain("Taller");
  expect(b.getUrl).toHaveBeenCalledTimes(2);
});
