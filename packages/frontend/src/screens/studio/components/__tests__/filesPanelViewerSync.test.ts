import { describe, expect, it } from "vitest";
import type { ViewerState } from "../useFilesPanelViewerState";
import { resolveViewerStateWithoutActiveFile } from "../filesPanelViewerSync";

const previewEntry = {
  name: "preview.svg",
  path: "preview.svg",
  kind: "file" as const,
};

describe("resolveViewerStateWithoutActiveFile", () => {
  it("clears a stale text viewer after its active file is removed", () => {
    const text: ViewerState = { mode: "text", entry: previewEntry, error: null };
    expect(resolveViewerStateWithoutActiveFile(text, text)).toEqual({ mode: "idle", entry: null, error: null });
  });

  it("keeps a document that finished opening before the loading frame's effects ran", () => {
    const loading: ViewerState = { mode: "loading", entry: previewEntry, error: null };
    const opened: ViewerState = { mode: "text", entry: previewEntry, error: null };
    expect(resolveViewerStateWithoutActiveFile(opened, loading)).toBe(opened);
  });

  it("keeps a new read of the same path when an older editor loses its file", () => {
    const previous: ViewerState = { mode: "text", entry: previewEntry, error: null };
    const reopened: ViewerState = { ...previous };
    expect(resolveViewerStateWithoutActiveFile(reopened, previous)).toBe(reopened);
  });

  it.each<ViewerState>([
    { mode: "idle", entry: null, error: null },
    { mode: "loading", entry: previewEntry, error: null },
    { mode: "image", entry: previewEntry, imageUrl: "/preview.svg", error: null },
    {
      mode: "unsupported",
      entry: previewEntry,
      rawUrl: "/preview.bin",
      error: "Unsupported",
    },
    { mode: "directory", entry: { ...previewEntry, kind: "directory" }, error: null },
    { mode: "error", entry: previewEntry, error: "Unable to load preview" },
  ])("preserves an intentional $mode viewer without a code-editor active file", (state) => {
    expect(resolveViewerStateWithoutActiveFile(state, state)).toBe(state);
  });
});
