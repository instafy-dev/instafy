// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  DEFAULT_CONVERSATION_SURFACES, chooseConversationArtifact, chooseConversationVersion, openConversationFile,
} from "../../../../workspace/conversationSurfaces";
import { ComposerArtifactPicker } from "../ComposerArtifactPicker";
import { conversationArtifacts } from "../composerArtifact";

it("offers the whole GLB without silently changing a part-specific request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const file = { id: "file:table.glb", path: "table.glb" };
  const state = chooseConversationArtifact(openConversationFile(DEFAULT_CONVERSATION_SURFACES, file), file.id);
  const part = { path: file.path, details: { label: "Pedestal", selection: {
    state: "verified" as const, revision: "a".repeat(40), blobOid: "b".repeat(40), nodeIndex: 1,
  } } };
  const onChoose = vi.fn();
  try {
    const data = conversationArtifacts(state, null, null, undefined, part);
    await act(async () => root.render(<ComposerArtifactPicker {...data} onChoose={onChoose} />));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Change context"]')!;
    expect(button.getAttribute("aria-label")).toContain("table.glb · Pedestal");
    await act(async () => button.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row => row.textContent?.includes("table.glb"))!;
    expect(item.textContent).toContain("Use whole model");
    expect(item.querySelector('[aria-label="Selected"]')).toBeNull();
    expect(onChoose).not.toHaveBeenCalled();
    await act(async () => item.click());
    expect(onChoose).toHaveBeenCalledWith(file.id);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("shows the chosen revision and offers the live model as a separate choice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const file = { id: "file:cube.glb", path: "cube.glb" };
  const initial = chooseConversationVersion(openConversationFile(DEFAULT_CONVERSATION_SURFACES, file), file.id,
    { revision: "cd".repeat(20), blobOid: "ab".repeat(20) });
  function Picker() {
    const [state, setState] = useState(initial);
    const artifacts = conversationArtifacts(state, null, { path: file.path, scalePercent: 140, yaw: 20 });
    return <ComposerArtifactPicker {...artifacts} onChoose={id => setState(chooseConversationArtifact(state, id))} />;
  }
  try {
    await act(async () => root.render(<Picker />));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Change context"]')!;
    expect(button.textContent).toContain("Version cdcdcdcd");
    expect(button.getAttribute("aria-label")).toContain("cube.glb · Version cdcdcdcd");
    expect(button.textContent).not.toContain("140%");
    await act(async () => button.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row => row.textContent?.includes("cube.glb"))!;
    expect(item.textContent).toContain("Use current version");
    expect(item.querySelector('[aria-label="Selected"]')).toBeNull();
    await act(async () => item.click());
    expect(button.textContent).toContain("140% · 20°");
    expect(button.textContent).not.toContain("Version");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
