// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Field } from "../../../../components/Field";
import { ProviderMenuSelect } from "../ProviderMenuSelect";
import { CredentialMenuSelect } from "../CredentialMenuSelect";

describe("form picker presentation", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") });
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove();
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });
  async function choose(label: string) {
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')]
      .find(node => node.textContent === label)!;
    await act(async () => item.click());
  }

  it("connects a visible provider label and preserves controlled, disabled and selection behavior", async () => {
    const changed = vi.fn();
    function Provider() {
      const [value, setValue] = useState<string>("openai");
      return <Field label="Provider" htmlFor="provider" labelId="provider-label">
        <ProviderMenuSelect id="provider" ariaLabel="AI provider" ariaLabelledBy="provider-label" value={value}
          options={[{ id: "openai", label: "OpenAI" }, { id: "deepseek", label: "DeepSeek" }, { id: "gemini", label: "Gemini", disabled: true }]}
          onSelect={next => { changed(next); setValue(next); }} />
      </Field>;
    }
    await act(async () => root.render(<Provider />));
    const trigger = container.querySelector<HTMLButtonElement>("#provider")!;
    expect(trigger.labels?.[0].textContent).toBe("Provider");
    expect(trigger.getAttribute("aria-labelledby")).toBe("provider-label");
    expect(trigger.classList.contains("bg-white")).toBe(true);
    expect(trigger.classList.contains("bg-slate-50")).toBe(false);
    await act(async () => trigger.click());
    await choose("Gemini");
    expect(changed).not.toHaveBeenCalled();
    await choose("DeepSeek");
    expect(changed).toHaveBeenCalledExactlyOnceWith("deepseek");
    expect(trigger.textContent).toBe("DeepSeek");
    expect(document.querySelector('[data-studio-popover]')).toBeNull();
  });

  it("keeps credential connection actions separate from selection and closes the menu", async () => {
    const selected = vi.fn();
    const connect = vi.fn();
    await act(async () => root.render(
      <Field label="Credential" htmlFor="credential" labelId="credential-label">
        <CredentialMenuSelect id="credential" ariaLabel="Credential" ariaLabelledBy="credential-label" value={null}
          credentials={[]} includeAccountDefaultOption onSelect={selected} onConnectNew={connect} />
      </Field>,
    ));
    const trigger = container.querySelector<HTMLButtonElement>("#credential")!;
    expect(trigger.labels?.[0].textContent).toBe("Credential");
    await act(async () => trigger.click());
    await choose("Add a connection…");
    expect(connect).toHaveBeenCalledOnce();
    expect(selected).not.toHaveBeenCalled();
    expect(document.querySelector('[data-studio-popover]')).toBeNull();
    await act(async () => trigger.click());
    await choose("Use account default");
    expect(selected).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("keeps a missing selection until the person chooses a specific same-name connection", async () => {
    const selected = vi.fn();
    const credentials = ["111111", "222222"].map(prefix => ({
      id: prefix + "-connection", label: "ChatGPT", kind: "codex_auth_json", isDefault: prefix === "111111",
      metadata: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01", revokedAt: null, lastUsedAt: null,
    }));
    function Picker() {
      const [value, setValue] = useState<string | null>("removed");
      return <CredentialMenuSelect id="connection" ariaLabel="Connection" value={value}
        credentials={credentials} onSelect={next => { selected(next); setValue(next); }} onConnectNew={vi.fn()} />;
    }
    await act(async () => root.render(<Picker />));
    const trigger = container.querySelector<HTMLButtonElement>("#connection")!;
    expect(trigger.textContent).toBe("Connection unavailable");
    await act(async () => trigger.click());
    expect(selected).not.toHaveBeenCalled();
    const label = "id …222222 · ChatGPT";
    await choose(label);
    expect(selected).toHaveBeenCalledExactlyOnceWith("222222-connection");
    expect(trigger.textContent).toBe(label);
  });
});
