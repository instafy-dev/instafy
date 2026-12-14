// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeFile } from "../../../../types";
import { useLiveEditorView } from "../useLiveEditorView";

const file: CodeFile = {
  id: "doc.md", path: "doc.md", label: "doc.md", generated: "before", modified: "before", originId: "origin",
};
const updated = { ...file, generated: "after", modified: "after" };
const view = { scrollTop: 450, selection: [17, 18] };

function makeEditor() {
  return {
    model: {},
    text: "",
    view,
    getModel() { return this.model; },
    getValue() { return this.text; },
    saveViewState: vi.fn(() => view),
    restoreViewState: vi.fn(function (this: { view: typeof view }, saved: typeof view) { this.view = saved; }),
    focus: vi.fn(),
  };
}

describe("useLiveEditorView", () => {
  let root: Root;
  let editor: ReturnType<typeof makeEditor>;
  let container: HTMLDivElement & { __studioEditorInstance?: typeof editor };
  let capture: ReturnType<typeof useLiveEditorView>;

  function Wrapper({ value }: { value: string }) {
    // Same timing as @monaco-editor/react's controlled value update.
    useEffect(() => {
      editor.text = value;
      editor.view = { scrollTop: 0, selection: [] };
    }, [value]);
    return null;
  }

  function Viewer({ active, owner, value }: { active: CodeFile; owner: string; value: string }) {
    capture = useLiveEditorView({ current: container }, active, owner);
    return <Wrapper value={value} />;
  }

  function render(active = file, owner = "space", value = active.modified) {
    root.render(<Viewer active={active} owner={owner} value={value} />);
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    editor = makeEditor();
    container = document.createElement("div");
    container.dataset.studioEditorPath = file.path;
    container.__studioEditorInstance = editor;
    document.body.append(container);
    root = createRoot(document.createElement("div"));
    await act(async () => render());
    editor.view = view;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("restores selection and scroll after the wrapper's value effect without taking focus", async () => {
    await act(async () => {
      capture(file.path, updated.modified);
      render(updated);
    });
    expect(editor.text).toBe("after");
    expect(editor.view).toEqual(view);
    expect(editor.restoreViewState).toHaveBeenCalledExactlyOnceWith(view);
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it.each(["path", "owner", "origin", "model", "editor", "detached", "draft", "new", "editor value"])(
    "discards a pending snapshot on a change to the %s", async change => {
      await act(async () => {
        capture(file.path, updated.modified);
        const next = { ...updated };
        if (change === "path") next.path = "other.md";
        if (change === "origin") next.originId = "other";
        if (change === "model") editor.model = {};
        if (change === "editor") container.__studioEditorInstance = makeEditor();
        if (change === "detached") container.remove();
        if (change === "draft") next.generated = "different";
        if (change === "new") next.isNew = true;
        render(next, change === "owner" ? "another" : "space", change === "editor value" ? "typing" : next.modified);
      });
      expect(editor.restoreViewState).not.toHaveBeenCalled();
      expect(editor.focus).not.toHaveBeenCalled();
    },
  );

  it("does not capture an uncommitted editor edit", async () => {
    editor.text = "still typing";
    await act(async () => capture(file.path, updated.modified));
    expect(editor.saveViewState).not.toHaveBeenCalled();
  });

  it("forgets a rejected refresh even if the same text arrives later", async () => {
    await act(async () => capture(file.path, updated.modified));
    await act(async () => render(updated));
    expect(editor.saveViewState).toHaveBeenCalledOnce();
    expect(editor.restoreViewState).not.toHaveBeenCalled();
  });
});
