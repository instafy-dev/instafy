// @vitest-environment jsdom

import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const showStatus = vi.hoisted(() => vi.fn());
vi.mock("../../sdk/instafy", () => ({
  controllerClient: {
    core: { baseUrl: "https://controller.example.test", resolveRequestContext: async () => ({ baseUrl: "https://controller.example.test", accessToken: "inert" }) },
  },
}));
vi.mock("../../status/useStatus", () => ({ useStatus: () => ({ showStatus }) }));

import { startSpaceOnThisComputer, useDesktopWorkspaceRestore, useRestoreDesktopWorkspace, useStartSpaceOnThisComputer } from "../desktopSpaceStart";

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

  it("asks the host about reopen and each paused handoff once, without an explicit start", async () => {
    const refresh = vi.fn(async () => {});
    const restore = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("restored");
    const subscribe = vi.fn<NonNullable<NonNullable<Window["instafyDesktop"]>["onPersonalBrowserStatus"]>>(() => vi.fn());
    const start = vi.fn();
    Object.assign(window.instafyDesktop!, {
      startDesktopRuntime: start, restoreDesktopWorkspace: restore, onPersonalBrowserStatus: subscribe,
    });
    function Workspace() {
      useRestoreDesktopWorkspace(SPACE);
      useDesktopWorkspaceRestore(SPACE, [], refresh);
      return null;
    }
    await act(async () => root.render(<StrictMode><Workspace /></StrictMode>));
    expect(restore).toHaveBeenCalledExactlyOnceWith(SPACE, "https://controller.example.test", undefined);
    expect(refresh).not.toHaveBeenCalled();
    const notify = subscribe.mock.calls.at(-1)![0] as (value: unknown) => void;
    const handoff = { projectId: SPACE, agentControlEnabled: false, humanInputRequest: { handoffId: "one" } };
    await act(async () => {
      notify({ ...handoff, projectId: OTHER_SPACE });
      notify({ ...handoff, agentControlEnabled: true });
      notify({ ...handoff, humanInputRequest: null });
    });
    expect(restore).toHaveBeenCalledTimes(1);
    await act(async () => { notify(handoff); notify(handoff); });
    expect(restore).toHaveBeenCalledTimes(2);
    expect(restore).toHaveBeenLastCalledWith(SPACE, "https://controller.example.test", "one");
    expect(refresh).toHaveBeenCalledTimes(1);
    // Taking over a working browser has no sign-in handoff. Wait for
    // Desktop to revoke the binding, then recover the ordinary worker once.
    const running = { projectId: SPACE, agentControlEnabled: true, runtimeId: "browser" };
    const paused = { ...running, agentControlEnabled: false };
    await act(async () => { notify(running); notify(paused); });
    expect(restore).toHaveBeenCalledTimes(2);
    await act(async () => {
      notify({ ...paused, runtimeId: undefined });
      notify({ ...paused, runtimeId: undefined });
    });
    expect(restore).toHaveBeenCalledTimes(3);
    expect(restore).toHaveBeenLastCalledWith(SPACE, "https://controller.example.test", undefined);
    expect(start).not.toHaveBeenCalled();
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
