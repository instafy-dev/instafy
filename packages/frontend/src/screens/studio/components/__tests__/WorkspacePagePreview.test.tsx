// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PAGE_LINK_MESSAGE, PAGE_PREVIEW_SANDBOX, PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS } from "../pagePreview";
import { WorkspacePagePreview } from "../WorkspacePagePreview";

const { read, native } = vi.hoisted(() => ({ read: vi.fn(), native: { value: false } }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native.value } }));
vi.mock("../../../../sdk/instafy", () => ({ controllerClient: { workspace: { files: { read } } } }));

let root: Root;
let container: HTMLDivElement;
const openFile = vi.fn();
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const frame = () => container.querySelector<HTMLIFrameElement>('[data-testid="page-preview-frame"]')!;
const css = (text: string) => ({ contentBase64: btoa(text), contentText: text, size: text.length });

beforeEach(async () => {
  read.mockReset().mockImplementation(async ({ path }: { path: string }) => {
    if (path === "site/a.css") return css("p{color:red}");
    return ["site/b.html", "index.html", "site/menu.pdf"].includes(path) ? css("there") : null;
  });
  openFile.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(
    <WorkspacePagePreview projectId="space" runtimeId="runtime" path="site/index.html" title="index.html" onOpenFile={openFile}
      html={'<link rel="stylesheet" href="a.css"><img src="none.png"><a href="b.html">b</a>'} />,
  ));
  await settle();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("shows the page in a frame of its own, and names a file it could not find", () => {
  expect(frame().getAttribute("sandbox")).toBe(PAGE_PREVIEW_SANDBOX);
  expect(frame().srcdoc).toContain("p{color:red}");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("A file this page uses can't be shown here: none.png");
});

it("opens another file of the space only when its own frame asks, after a press", async () => {
  const send = async (source: Window | null, address: unknown) => {
    act(() => { window.dispatchEvent(new MessageEvent("message", { source, data: { type: PAGE_LINK_MESSAGE, address } })); });
    await settle();
  };
  await send(window, "b.html");
  await send(frame().contentWindow, 7);
  await send(frame().contentWindow, "index.html");
  const pressed = { isActive: false };
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: pressed });
  await send(frame().contentWindow, "b.html");
  expect(openFile).not.toHaveBeenCalled();
  pressed.isActive = true;
  await send(frame().contentWindow, "b.html#top");
  await send(frame().contentWindow, "../");
  await send(frame().contentWindow, "menu.pdf");
  // A dead link keeps the person on the page, and says so.
  await send(frame().contentWindow, "gone.html");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("That link's file can't be opened here: site/gone.html");
  Reflect.deleteProperty(navigator, "userActivation");
  expect(openFile.mock.calls).toEqual([["site/b.html"], ["index.html"], ["site/menu.pdf"]]);
});

it("changes with the space's saves, once for a burst, and stays put when nothing in it changed", async () => {
  vi.useFakeTimers();
  try {
    const before = frame().srcdoc;
    const reads = () => read.mock.calls.filter(([request]) => request.path === "site/a.css").length;
    const saved = (projectId: string) =>
      act(() => { window.dispatchEvent(new CustomEvent("instafy:workspace-commit", { detail: { projectId } })); });
    const pause = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const first = reads();
    saved("another-space");
    await pause();
    expect(reads()).toBe(first);
    saved("space");
    saved("space");
    saved("space");
    await pause();
    expect(reads()).toBe(first + 1);
    expect(frame().srcdoc).toBe(before);
    read.mockImplementation(async ({ path }: { path: string }) => (path === "site/a.css" ? css("p{color:blue}") : null));
    saved("space");
    await pause();
    expect(frame().srcdoc).toContain("p{color:blue}");
  } finally {
    vi.useRealTimers();
  }
});

it("runs no scripts in the phone apps, and says so", async () => {
  native.value = true;
  try {
    act(() => root.render(
      <WorkspacePagePreview projectId="space" runtimeId={null} path="menu.html" title="menu.html" onOpenFile={openFile}
        html="<h1>Menu</h1><script>run()</script>" />,
    ));
    await settle();
    expect(frame().getAttribute("sandbox")).toBe(PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS);
    expect(frame().srcdoc).not.toContain("<script");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("scripts don't run in the phone app");
  } finally {
    native.value = false;
  }
});
