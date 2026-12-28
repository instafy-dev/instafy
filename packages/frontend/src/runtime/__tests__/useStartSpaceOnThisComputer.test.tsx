// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const showStatus = vi.hoisted(() => vi.fn());
vi.mock("../../sdk/instafy", () => ({
  controllerClient: {
    core: { resolveRequestContext: async () => ({ baseUrl: "https://controller.example.test", accessToken: "inert" }) },
  },
}));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({ showStatus }) }));

import { startSpaceOnThisComputer, useStartSpaceOnThisComputer } from "../desktopSpaceStart";

const SPACE = "11111111-2222-4333-8444-555555555555";
const OTHER_SPACE = "22222222-2222-4333-8444-555555555555";

describe("a control that starts the open space on this computer", () => {
  let root: Root;
  let control: ReturnType<typeof useStartSpaceOnThisComputer>;
  let settle: { resolve: (value: unknown) => void; reject: (error: Error) => void };

  function Control({ projectId }: { projectId: string | null }) {
    control = useStartSpaceOnThisComputer(projectId);
    return null;
  }
  const render = (projectId: string | null = SPACE) => act(async () => root.render(<Control projectId={projectId} />));

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    showStatus.mockClear();
    Object.assign(window, {
      instafyDesktop: {
        startDesktopRuntime: () => new Promise((resolve, reject) => { settle = { resolve, reject }; }),
        desktopRuntimeStatus: async () => ({ running: true, projectId: SPACE, runtimeId: "runtime-1" }),
      },
    });
    root = createRoot(document.createElement("div"));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("shows its own start while it is under way, and says how it went", async () => {
    await render();
    expect(control).toMatchObject({ available: true, starting: false });
    await act(async () => control.start?.());
    expect(control.starting).toBe(true);
    await act(async () => settle.resolve({ pid: 42 }));
    expect(control.starting).toBe(false);
    expect(showStatus).toHaveBeenCalledExactlyOnceWith("Started this space on this computer.", "success", 3200);
  });

  it("shows a start made elsewhere, such as Studio's own for a turn that waits, and none of another space", async () => {
    await render();
    await act(async () => void startSpaceOnThisComputer(OTHER_SPACE));
    expect(control.starting).toBe(false);
    await act(async () => settle.resolve({ pid: 1 }));

    await act(async () => void startSpaceOnThisComputer(SPACE));
    expect(control.starting).toBe(true);
    await render(OTHER_SPACE);
    expect(control.starting).toBe(false);
    await render();
    expect(control.starting).toBe(true);
    await act(async () => settle.reject(new Error("Instafy is still working on this computer.")));
    expect(control.starting).toBe(false);
    // Whoever started it says how that went, not this control.
    expect(showStatus).not.toHaveBeenCalled();
  });

  it("has nothing to press without a space, or outside Instafy Desktop", async () => {
    await render(null);
    expect(control).toMatchObject({ available: true, start: null });
    delete (window as { instafyDesktop?: unknown }).instafyDesktop;
    await render();
    expect(control).toMatchObject({ available: false, starting: false, start: null });
  });
});
