// @vitest-environment jsdom

import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { EditorProps } from "@monaco-editor/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodeEditor } from "../CodeEditor";

type EditorModule = { default: ComponentType<EditorProps> };
const editorModule: EditorModule = { default: ({ path }) => <div data-testid="editor">{path}</div> };

describe("code editor download", () => {
  let root: Root;
  let container: HTMLDivElement;
  const show = (view: ReactNode) => act(async () => root.render(view));
  const editor = () => container.querySelector('[data-testid="editor"]')?.textContent;
  const alert = () => container.querySelector('[role="alert"]')?.textContent;
  const retry = () => act(async () => {
    Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry")?.click();
  });

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("starts with the first file that opens, shows its loading text, and serves later files", async () => {
    let finish!: (module: EditorModule) => void;
    const load = vi.fn(() => new Promise<EditorModule>((resolve) => { finish = resolve; }));
    const CodeEditor = createCodeEditor(load);
    expect(load).not.toHaveBeenCalled();

    await show(<CodeEditor key="a.ts" path="a.ts" loading="Loading file…" />);
    expect(container.textContent).toBe("Loading file…");
    await act(async () => finish(editorModule));
    expect(editor()).toBe("a.ts");

    await show(<CodeEditor key="b.ts" path="b.ts" loading="Loading file…" />);
    expect(editor()).toBe("b.ts");
    expect(load).toHaveBeenCalledOnce();
  });

  it("keeps a failure inside the file view, and fetches again on Retry and with the next file", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const load = vi.fn<() => Promise<EditorModule>>()
      .mockRejectedValueOnce(new Error("chunk unavailable"))
      .mockRejectedValueOnce(new Error("chunk unavailable"))
      .mockResolvedValue(editorModule);
    const CodeEditor = createCodeEditor(load);
    const view = (path: string) => <><div>File list</div><CodeEditor key={path} path={path} /></>;

    await show(view("a.ts"));
    expect(container.textContent).toContain("File list");
    expect(alert()).toContain("Check your connection and try again.");

    await retry();
    expect(load).toHaveBeenCalledTimes(2);
    expect(alert()).toContain("Check your connection, then reload the app.");

    await show(view("b.ts"));
    expect(load).toHaveBeenCalledTimes(3);
    expect(alert()).toBeUndefined();
    expect(editor()).toBe("b.ts");
  });
});
