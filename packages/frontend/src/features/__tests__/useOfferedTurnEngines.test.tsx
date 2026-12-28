// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrontendTurnEngineConnect, FrontendTurnEngineContribution } from "../frontendFeatureModule";
import { registeredTurnEngines, registerTurnEngines } from "../turnEngineRegistry";
import { useOfferedTurnEngines, type OfferedTurnEngine } from "../useOfferedTurnEngines";

const Choice = () => null;
const engine = (id: string, isOffered: FrontendTurnEngineConnect["isOffered"]): FrontendTurnEngineContribution => ({
  id,
  connect: { label: id.toUpperCase(), isOffered, Choice },
});
const fetchRuntimeStatus = vi.fn(async () => null);
const resolveControllerUrl = async () => "https://controller.example.test";
const applicationEngines = registeredTurnEngines();
afterAll(() => registerTurnEngines(applicationEngines));

describe("useOfferedTurnEngines", () => {
  let root: Root;
  let offered: readonly OfferedTurnEngine[];
  let answers: Array<readonly OfferedTurnEngine[]>;

  function Probe({ enabled, projectId }: { enabled: boolean; projectId: string | null }) {
    offered = useOfferedTurnEngines({ enabled, projectId, fetchRuntimeStatus, resolveControllerUrl });
    answers.push(offered);
    return null;
  }
  const render = (enabled = true, projectId: string | null = "space") =>
    act(async () => root.render(<Probe enabled={enabled} projectId={projectId} />));
  const ids = () => offered.map(({ id }) => id);

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    answers = [];
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  it("lists the engines that can be chosen here, and leaves out one that can't say", async () => {
    const here = vi.fn(async () => true);
    registerTurnEngines([
      { id: "agent-settings-only" },
      engine("here", here),
      engine("elsewhere", async () => false),
      engine("broken", async () => { throw new Error("offline"); }),
    ]);
    await render();
    expect(offered).toEqual([{ id: "here", label: "HERE", Choice }]);
    expect(here).toHaveBeenCalledExactlyOnceWith({ projectId: "space", fetchRuntimeStatus, resolveControllerUrl });
  });

  it("asks nothing until the chat asks for an AI, nor without a space", async () => {
    const here = vi.fn(async () => true);
    registerTurnEngines([engine("here", here)]);
    await render(false);
    await render(true, null);
    expect(here).not.toHaveBeenCalled();
    expect(ids()).toEqual([]);
    await render();
    expect(ids()).toEqual(["here"]);
    await render(false);
    expect(ids()).toEqual([]);
  });

  it("asks again when the person comes back to the window, and keeps its list when nothing changed", async () => {
    let installed = true;
    registerTurnEngines([engine("here", async () => installed)]);
    await render();
    const before = offered;
    const comeBack = () => act(async () => { window.dispatchEvent(new Event("focus")); });
    await comeBack();
    expect(offered).toBe(before);
    installed = false;
    await comeBack();
    expect(ids()).toEqual([]);
  });

  it("drops an answer for a space the person has left", async () => {
    const settle: Record<string, (value: boolean) => void> = {};
    registerTurnEngines([
      engine("here", ({ projectId }) => new Promise<boolean>((resolve) => { settle[projectId] = resolve; })),
    ]);
    await render(true, "first");
    await render(true, "second");
    await act(async () => settle.first?.(true));
    expect(ids()).toEqual([]);
    await act(async () => settle.second?.(true));
    expect(ids()).toEqual(["here"]);
  });
});
