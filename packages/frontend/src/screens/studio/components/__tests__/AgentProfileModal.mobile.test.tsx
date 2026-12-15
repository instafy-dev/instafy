// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentProfileModal } from "../AgentProfileModal";
import { ModelMenuSelect } from "../ModelMenuSelect";
import { reasoningOptions, type AiReasoningEffort } from "../../../../utils/aiReasoning";

const onModelChange = vi.fn();
const onClose = vi.fn();
const onSave = vi.fn();
function Editor({ pending = false, isOpen = true }: { pending?: boolean; isOpen?: boolean }) {
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<AiReasoningEffort | null>(null);
  return <AgentProfileModal isOpen={isOpen} mode="edit" title="Edit bot" pending={pending}
    handle="helper" displayName="Helper" avatarImageUrl=""
    onHandleChange={() => {}} onDisplayNameChange={() => {}} onAvatarImageUrlChange={() => {}}
    description="Keep replies concise." onDescriptionChange={() => {}}
    modelId={model} modelOptions={[{ id: "balanced", label: "Balanced" }, { id: "reasoning", label: "Reasoning" }]}
    onModelChange={(next) => { onModelChange(next); setModel(next); }}
    reasoningOptions={reasoningOptions(true, model)} reasoningEffort={effort} onReasoningChange={setEffort}
    onClose={onClose} onSave={() => onSave(model)} />;
}

describe("agent model editing on phones", () => {
  let root: Root;
  let container: HTMLDivElement;
  let viewport: EventTarget & { offsetTop: number; offsetLeft: number; width: number; height: number; scale: number };
  let desktop: boolean;
  let breakpointListeners: Set<(event: MediaQueryListEvent) => void>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    desktop = false;
    breakpointListeners = new Set();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query === "(min-width: 640px)" && desktop,
      media: query,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (query === "(min-width: 640px)") breakpointListeners.add(listener);
      },
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        breakpointListeners.delete(listener);
      },
    })));
    viewport = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, width: 390, height: 844, scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const customInput = () => document.querySelector<HTMLInputElement>('[data-testid="agent-profile-model-select-custom-input"]')!;
  const applyCustom = () => document.querySelector<HTMLButtonElement>('[data-testid="agent-profile-model-select-custom-apply"]')!;
  async function render(pending = false) { await act(async () => root.render(<Editor pending={pending} />)); }
  async function typeCustom(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(customInput(), value);
      customInput().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function choose(label: string, role = "option") {
    await act(async () => [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)]
      .find((item) => item.textContent === label)!.click());
  }

  it("keeps known, default and custom model choices in one phone dialog until explicit Save", async () => {
    await render();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.querySelector('[role="dialog"]')!.parentElement!.style.width).toBe("390px");
    expect(document.querySelector('[data-studio-popover]')).toBeNull();
    const modelChoices = document.querySelector('[role="listbox"]')!;
    expect(document.getElementById(modelChoices.getAttribute("aria-labelledby")!)?.textContent).toBe("Model");
    await choose("Reasoning");
    expect(onModelChange).toHaveBeenLastCalledWith("reasoning");
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe("Reasoning");
    await choose("Default (recommended)");
    expect(onModelChange).toHaveBeenLastCalledWith(null);
    await typeCustom("  team/custom-model  ");
    await act(async () => applyCustom().click());
    expect(onModelChange).toHaveBeenLastCalledWith("team/custom-model");
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-studio-popover]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="agent-profile-save"]')!.click());
    expect(onSave).toHaveBeenCalledExactlyOnceWith("team/custom-model");
  });

  it("shows only the operator's model while using Instafy AI", async () => {
    await act(async () => root.render(
      <AgentProfileModal isOpen mode="octo" title="Edit @octo"
        handle="octo" displayName="Octo" avatarImageUrl="" description=""
        onHandleChange={vi.fn()} onDisplayNameChange={vi.fn()} onAvatarImageUrlChange={vi.fn()}
        onDescriptionChange={vi.fn()} onClose={onClose} onSave={onSave}
        modelId="gpt-6.3-astra" managedModelLabel="GPT-6 Luna" modelOptions={[{ id: "gpt-6.3-astra", label: "gpt-6.3-astra" }]} onModelChange={onModelChange}
      />,
    ));
    expect(document.body.textContent).toContain("GPT-6 Luna");
    expect(document.body.textContent).not.toContain("gpt-6.3-astra");
    expect(document.querySelector('[data-testid="agent-profile-model-select"]')).toBeNull();
    expect(onModelChange).not.toHaveBeenCalled();
  });

  it("distinguishes the default login model from selecting Astra explicitly", async () => {
    const astra = "gpt-6.3-astra";
    await act(async () => root.render(
      <AgentProfileModal isOpen mode="octo" title="Edit @octo"
        handle="octo" displayName="Octo" avatarImageUrl="" description=""
        onHandleChange={vi.fn()} onDisplayNameChange={vi.fn()} onAvatarImageUrlChange={vi.fn()}
        onDescriptionChange={vi.fn()} onClose={onClose} onSave={onSave}
        modelId={null} defaultModel={astra} modelOptions={[{ id: astra, label: astra }]} onModelChange={onModelChange}
      />,
    ));
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe(`Default (${astra})`);
    expect(onModelChange).not.toHaveBeenCalled();
    await choose(astra);
    expect(onModelChange).toHaveBeenCalledExactlyOnceWith(astra);
  });

  it("pins Octo's displayed default with one explicit action, without saving yet", async () => {
    const onCredentialChange = vi.fn();
    const credential = {
      id: "codex", label: "Personal", kind: "codex_auth_json", isDefault: true, metadata: {},
      createdAt: "2026-01-01", updatedAt: "2026-01-01", revokedAt: null, lastUsedAt: null,
    };
    await act(async () => root.render(
      <AgentProfileModal isOpen mode="octo" title="Edit @octo"
        handle="octo" displayName="Octo" avatarImageUrl="" description=""
        onHandleChange={vi.fn()} onDisplayNameChange={vi.fn()} onAvatarImageUrlChange={vi.fn()}
        onDescriptionChange={vi.fn()} onClose={onClose} onSave={onSave}
        credentials={[credential]} credentialId={credential.id} onCredentialChange={onCredentialChange}
        credentialHint="Following your default connection."
      />,
    ));
    expect(onCredentialChange).not.toHaveBeenCalled();
    const pin = document.querySelector<HTMLButtonElement>('[data-testid="agent-profile-pin-credential"]')!;
    expect(pin.textContent).toBe("Use this connection for Octo");
    await act(async () => pin.click());
    expect(onCredentialChange).toHaveBeenCalledExactlyOnceWith(credential.id);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows the request limit for Astra and lets the person opt into Persistent", async () => {
    await render();
    expect(document.body.textContent).not.toContain("50 model requests");
    await typeCustom("gpt-6.3-astra");
    await act(async () => applyCustom().click());
    expect(document.body.textContent).toContain("50 model requests");
    const reasoning = document.querySelector<HTMLButtonElement>('[data-testid="agent-profile-reasoning-select"]')!;
    expect(reasoning.textContent).toContain("Default reasoning");
    await act(async () => reasoning.click());
    await choose("Persistent");
    expect(reasoning.textContent).toContain("Persistent");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("preserves the custom draft, focused element and cursor when the keyboard shrinks the viewport", async () => {
    await render();
    await typeCustom("another-model");
    const input = customInput();
    await act(async () => { input.focus(); input.setSelectionRange(3, 6); });
    await act(async () => {
      viewport.height = 310; viewport.offsetTop = 20;
      viewport.dispatchEvent(new Event("resize"));
      await new Promise(requestAnimationFrame);
    });
    expect(customInput()).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("another-model");
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 6]);
    expect(document.querySelector('[role="dialog"]')!.parentElement!.style.height).toBe("310px");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })));
    expect(onModelChange).not.toHaveBeenCalled();
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(onModelChange).toHaveBeenCalledExactlyOnceWith("another-model");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("keeps an unapplied custom model and caret through rotation, then adopts the new layout on reopen", async () => {
    await render();
    await typeCustom("team/unapplied-model");
    const input = customInput();
    await act(async () => { input.focus(); input.setSelectionRange(5, 9); });
    await act(async () => {
      desktop = true;
      const event = { matches: true, media: "(min-width: 640px)" } as MediaQueryListEvent;
      for (const listener of breakpointListeners) listener(event);
      Object.assign(viewport, { width: 844, height: 390 });
      viewport.dispatchEvent(new Event("resize"));
      await new Promise(requestAnimationFrame);
    });
    expect(customInput()).toBe(input);
    expect(input.value).toBe("team/unapplied-model");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 9]);
    expect(document.querySelector('[role="dialog"]')!.parentElement!.style.width).toBe("844px");
    expect(onModelChange).not.toHaveBeenCalled();

    await act(async () => root.render(<Editor isOpen={false} />));
    await render();
    expect(customInput()).toBeNull();
    expect(document.querySelector('[role="dialog"]')!.parentElement!.style.width).toBe("");
    expect(document.querySelector('[data-testid="agent-profile-model-select"]')).not.toBeNull();
  });

  it("blocks model changes and dismissal while saving", async () => {
    await render();
    await typeCustom("team/model");
    await render(true);
    expect(customInput().disabled).toBe(true);
    expect(applyCustom().disabled).toBe(true);
    expect([...document.querySelectorAll('[role="option"]')].every((item) => item.getAttribute("aria-disabled") === "true")).toBe(true);
    const close = document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
    expect(close.disabled).toBe(true);
    await choose("Balanced");
    await act(async () => {
      applyCustom().click(); close.click();
      customInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([false, true])("supports custom selections without catalog models (default option: %s)", async (includeDefaultOption) => {
    await act(async () => root.render(<ModelMenuSelect presentation="inline" options={[]} value="private-model"
      includeDefaultOption={includeDefaultOption} ariaLabel="Choose model" onSelect={onModelChange}
      triggerTestId="agent-profile-model-select" />));
    expect(customInput().value).toBe("private-model");
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(includeDefaultOption ? 1 : 0);
    expect(document.querySelector('[role="option"][aria-selected="true"]')).toBeNull();
    await typeCustom("  replacement  ");
    await act(async () => applyCustom().click());
    expect(onModelChange).toHaveBeenCalledExactlyOnceWith("replacement");
  });

  it("keeps the existing desktop model menu even inside a narrow parent", async () => {
    desktop = true;
    container.style.width = "320px";
    await render();
    expect(customInput()).toBeNull();
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')!.parentElement!.style.width).toBe("");
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="agent-profile-model-select"]')!;
    expect(trigger.labels?.[0].textContent).toBe("Model");
    expect(document.getElementById(trigger.getAttribute("aria-labelledby")!)?.textContent).toBe("Model");
    await act(async () => trigger.click());
    expect(document.querySelector('[data-studio-popover]')).not.toBeNull();
    await typeCustom("  desktop-model  ");
    await act(async () => applyCustom().click());
    expect(onModelChange).toHaveBeenCalledExactlyOnceWith("desktop-model");
    expect(document.querySelector('[data-studio-popover]')).toBeNull();
    expect(trigger.textContent).toContain("desktop-model");
    expect(onSave).not.toHaveBeenCalled();
  });
});
