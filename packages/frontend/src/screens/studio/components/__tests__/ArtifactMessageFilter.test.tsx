// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ArtifactMessageFilter, useArtifactMessageFilter } from "../ArtifactMessageFilter";
import type { ArtifactChoice } from "../composerArtifact";

const model: ArtifactChoice = { id: "file:old/base.glb", label: "base.glb", target: { kind: "model", path: "old/base.glb" } };
const brief: ArtifactChoice = { id: "file:brief.md", label: "brief.md", target: { kind: "file", path: "brief.md" } };
const browser: ArtifactChoice = { id: "browser", label: "Browser", target: { kind: "browser" } };

function Harness({ scope, choice }: { scope: string | null; choice?: ArtifactChoice }) {
  const filter = useArtifactMessageFilter(scope, choice);
  return <>
    <ArtifactMessageFilter {...filter} />
    <output>{filter.active?.id ?? "all"}</output>
    <textarea aria-label="Draft" />
  </>;
}

it("filters locally, follows the active resource and clears when leaving the chat or closing the resource", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = async (choice?: ArtifactChoice, scope: string | null = "chat") => {
    await act(async () => root.render(<Harness choice={choice} scope={scope} />));
  };
  const select = async (which: string) => {
    await act(async () => host.querySelector<HTMLElement>(`[data-testid="chat-${which}-messages"]`)!.click());
  };
  const focus = () => host.querySelector("output")!.textContent;
  try {
    await render(model);
    expect(focus()).toBe("all");
    expect(host.querySelector('[aria-label="Messages related to old/base.glb"]')).not.toBeNull();
    const draft = host.querySelector("textarea")!;
    draft.value = "A work in progress";
    await select("related");
    expect(focus()).toBe(model.id);
    await render(brief);
    expect(focus()).toBe(brief.id);
    await select("all");
    expect(focus()).toBe("all");
    expect(host.querySelector("textarea")?.value).toBe("A work in progress");
    await select("related");
    await render(brief, "other chat");
    expect(focus()).toBe("all");
    await render(brief);
    expect(focus()).toBe("all");
    for (const hidden of [undefined, browser]) {
      await select("related");
      await render(hidden);
      expect(host.querySelector('[role="radiogroup"]')).toBeNull();
      await render(brief);
      expect(focus()).toBe("all");
    }
    await select("related");
    await render(brief, null);
    expect(focus()).toBe("all");
    expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
