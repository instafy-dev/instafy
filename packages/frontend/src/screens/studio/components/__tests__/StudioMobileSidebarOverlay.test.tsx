// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StudioMobileSidebarOverlay } from "../StudioMobileSidebarOverlay";

const { setOverlaysWebView } = vi.hoisted(() => ({ setOverlaysWebView: vi.fn() }));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "ios" } }));
vi.mock("@capacitor/status-bar", () => ({
  StatusBar: { getInfo: async () => ({ overlays: false }), setOverlaysWebView },
}));

it("keeps the iOS web view at the same inset when navigation opens and closes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<StudioMobileSidebarOverlay onClose={() => {}}>Sidebar</StudioMobileSidebarOverlay>));
    expect(document.querySelector('[data-testid="mobile-sidebar-surface"]')?.textContent).toBe("Sidebar");
    await vi.dynamicImportSettled();
    await act(async () => root.render(null));
    await vi.dynamicImportSettled();
    expect(setOverlaysWebView).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
