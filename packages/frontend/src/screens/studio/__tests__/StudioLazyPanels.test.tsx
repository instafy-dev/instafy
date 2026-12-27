// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilesPanel, SourceControlDrawer } from "../StudioLazyPanels";

vi.mock("../components/FilesPanel", () => new Promise(() => undefined));
vi.mock("../components/SourceControlDrawer", () => new Promise(() => undefined));

describe("Studio lazy panel fallbacks", () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    portal = document.createElement("div");
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    container.remove();
    portal.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("keeps workspace tabs available while the file editor downloads", async () => {
    const selectChat = vi.fn();
    await act(async () => root.render(<FilesPanel previewOwnerId="user"
      tabsSlot={<button onClick={selectChat}>Conversation tab</button>} />));

    expect(container.querySelector("button")?.textContent).toBe("Conversation tab");
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading files");
    await act(async () => container.querySelector("button")?.click());
    expect(selectChat).toHaveBeenCalledOnce();
  });

  it("keeps the file drawer's loading status and Close inside its portal", async () => {
    const close = vi.fn();
    await act(async () => root.render(<FilesPanel previewOwnerId="user" renderMode="portal"
      explorerPortalTarget={portal} onRequestCloseExplorer={close} />));

    expect(container.textContent).toBe("");
    expect(portal.querySelector('[aria-label="Close files"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(portal.querySelector('[role="status"]')?.textContent).toContain("Loading files");
    await act(async () => portal.querySelector<HTMLButtonElement>('[aria-label="Close files"]')?.click());
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["files", "editor", "changes", "history"])("keeps %s loading controls in the docked header", async (kind) => {
    const header = document.createElement("div");
    document.body.append(header);
    const close = vi.fn();
    try {
      await act(async () => root.render(kind === "changes" || kind === "history"
        ? <SourceControlDrawer title={kind === "history" ? "History" : "Changes"} headerPortalTarget={header} onRequestClose={close} />
        : <FilesPanel previewOwnerId="user" renderMode={kind === "files" ? "portal" : "workspace"}
          explorerPortalTarget={portal} explorerHeaderPortalTarget={header} onRequestCloseExplorer={close} />));
      expect(header.textContent).toContain(kind === "history" ? "History" : kind === "changes" ? "Changes" : "Files");
      expect(header.querySelector('[role="status"]')).toBeNull();
      expect(header.querySelector("button")).not.toBeNull();
      expect(((kind === "changes" || kind === "history") ? container : portal).querySelector("button")).toBeNull();
      await act(async () => header.querySelector("button")?.click());
      expect(close).toHaveBeenCalledOnce();
    } finally {
      header.remove();
    }
  });

  it("names the loading frame after the drawer it opens", async () => {
    await act(async () => root.render(<SourceControlDrawer title="History" onRequestClose={vi.fn()} />));
    expect(container.querySelector('[aria-label="Close history"]')).not.toBeNull();
  });

  it("allows closing Changes while its panel downloads", async () => {
    const close = vi.fn();
    await act(async () => root.render(<SourceControlDrawer onRequestClose={close} />));

    expect(container.querySelector('[aria-label="Close changes"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading changes");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close changes"]')?.click());
    expect(close).toHaveBeenCalledOnce();
  });
});
