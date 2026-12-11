// @vitest-environment jsdom

import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock is hoisted above module-level consts, so the spy has to be too.
const { setPreference } = vi.hoisted(() => ({ setPreference: vi.fn() }));

vi.mock("../../../sdk/instafy", () => ({ controllerClient: { runtimes: { setPreference } } }));

import { useSetPreferredRuntime } from "../useSetPreferredRuntime";

const PROJECT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const RUNTIME_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

describe("useSetPreferredRuntime", () => {
  let container: HTMLDivElement;
  let root: Root;
  let setPreferredRuntime: ReturnType<typeof useSetPreferredRuntime>;
  let clearRequested: { current: boolean };
  const refreshRuntimeStatuses = vi.fn(async () => {});
  const showStatus = vi.fn();

  function Harness({ enabled = true }: { enabled?: boolean }) {
    clearRequested = useRef(false);
    setPreferredRuntime = useSetPreferredRuntime({
      enabled,
      projectId: PROJECT_ID,
      refreshRuntimeStatuses,
      showStatus,
      preferenceClearRequestedRef: clearRequested,
    });
    return null;
  }

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setPreference.mockReset();
    refreshRuntimeStatuses.mockClear();
    showStatus.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("selects the machine and reads the machines again", async () => {
    setPreference.mockResolvedValue({ projectId: PROJECT_ID, runtimeId: RUNTIME_ID });
    await expect(setPreferredRuntime(RUNTIME_ID)).resolves.toBe(true);
    expect(setPreference.mock.calls).toEqual([[{ projectId: PROJECT_ID, runtimeId: RUNTIME_ID }]]);
    expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
    expect(showStatus).not.toHaveBeenCalled();
    expect(clearRequested.current).toBe(false);
  });

  it("leaves the selection alone when the machine can't be selected", async () => {
    // It used to end the selection there was, and say that machine was gone.
    for (const refuse of [async () => null, async () => Promise.reject(new Error("no session"))]) {
      setPreference.mockReset();
      setPreference.mockImplementation(refuse);
      refreshRuntimeStatuses.mockClear();
      showStatus.mockReset();
      await expect(setPreferredRuntime(RUNTIME_ID)).resolves.toBe(false);
      expect(setPreference.mock.calls).toEqual([[{ projectId: PROJECT_ID, runtimeId: RUNTIME_ID }]]);
      expect(showStatus.mock.calls).toEqual([
        ["Couldn't select that machine. Your selection hasn't changed.", "warning", 4000],
      ]);
      // The list that offered it can be out of date.
      expect(refreshRuntimeStatuses).toHaveBeenCalledTimes(1);
      expect(clearRequested.current).toBe(false);
    }
  });

  it("marks a selection this page ends as its own, until that fails", async () => {
    let marked: boolean | null = null;
    setPreference.mockImplementation(async () => {
      marked = clearRequested.current;
      return { projectId: PROJECT_ID, runtimeId: null };
    });
    await expect(setPreferredRuntime(null)).resolves.toBe(true);
    expect(marked).toBe(true);
    // The status answer that brings the change takes the mark off (useRuntimeStatusRefresh).
    expect(clearRequested.current).toBe(true);

    setPreference.mockImplementation(async () => null);
    await expect(setPreferredRuntime(null)).resolves.toBe(false);
    expect(clearRequested.current).toBe(false);
    expect(showStatus).toHaveBeenLastCalledWith("Couldn't change the selected machine.", "error", 4000);
  });

  it("asks nothing for someone who can't change the space", async () => {
    await act(async () => root.render(<Harness enabled={false} />));
    await expect(setPreferredRuntime(RUNTIME_ID)).resolves.toBe(false);
    expect(setPreference).not.toHaveBeenCalled();
  });
});
