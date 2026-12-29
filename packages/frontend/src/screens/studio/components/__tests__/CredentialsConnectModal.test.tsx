// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrontendTurnEngineConnectChoiceProps } from "../../../../features/frontendFeatureModule";
import {
  CredentialsConnectModal,
  type CredentialsConnectEngineChoices,
  type CredentialsConnectModalProps,
} from "../CredentialsConnectModal";

const nativeBackMock = vi.hoisted(() => ({
  enabled: false,
  handler: null as null | (() => void),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "android", isNativePlatform: () => false } }));
vi.mock("@capacitor/app", () => ({ App: {
  addListener: async (_event: string, handler: () => void) => {
    nativeBackMock.enabled = true;
    nativeBackMock.handler = handler;
    return { remove: async () => { nativeBackMock.enabled = false; } };
  },
} }));

function mockDesktopWidth(isDesktop: boolean, finePointer = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: (isDesktop && query === "(min-width: 640px)") || (finePointer && query === "(pointer: fine)"),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
}

function createProps(
  overrides: Partial<CredentialsConnectModalProps> = {},
): CredentialsConnectModalProps {
  return {
    canManageAiConnections: true,
    canUseDesktopConnect: true,
    desktopCodexAuthJsonStatus: {
      exists: true,
    },
    connectModalOpen: true,
    connectModalStep: "picker",
    connectPending: false,
    deviceAuthBusy: false,
    deviceAuthCompleting: false,
    apiKeyPendingProvider: null,
    showAdvanced: false,
    labelDraft: "",
    openaiApiKeyDraft: "",
    openaiLabelDraft: "",
    deepseekApiKeyDraft: "",
    deepseekLabelDraft: "",
    zaiApiKeyDraft: "",
    zaiLabelDraft: "",
    geminiApiKeyDraft: "",
    deviceAuthError: null,
    deviceAuthProvider: null,
    deviceAuthSession: null,
    fileInputRef: { current: null },
    onClose: vi.fn(),
    onBack: vi.fn(),
    onStepChange: vi.fn(),
    onShowAdvancedChange: vi.fn(),
    onLabelDraftChange: vi.fn(),
    onOpenaiApiKeyDraftChange: vi.fn(),
    onOpenaiLabelDraftChange: vi.fn(),
    onDeepseekApiKeyDraftChange: vi.fn(),
    onDeepseekLabelDraftChange: vi.fn(),
    onZaiApiKeyDraftChange: vi.fn(),
    onZaiLabelDraftChange: vi.fn(),
    onGeminiApiKeyDraftChange: vi.fn(),
    onConnectCodex: vi.fn(),
    canDevSeedCodex: false,
    onDevSeedCodex: vi.fn(),
    onBeginDeviceAuth: vi.fn(),
    onCancelDeviceAuthSession: vi.fn(),
    onTriggerUpload: vi.fn(),
    onUploadFile: vi.fn(),
    onConnectApiKey: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function pendingDeviceSession(
  overrides: Partial<NonNullable<CredentialsConnectModalProps["deviceAuthSession"]>> = {},
): NonNullable<CredentialsConnectModalProps["deviceAuthSession"]> {
  return {
    sessionId: "session-1",
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "ABCD-EFGH",
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    pollIntervalSeconds: 5,
    status: "pending",
    ...overrides,
  };
}

describe("CredentialsConnectModal", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockDesktopWidth(true);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    nativeBackMock.enabled = false;
    nativeBackMock.handler = null;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = "";
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  describe("with a turn engine such as Claude Code to choose", () => {
    let choice: FrontendTurnEngineConnectChoiceProps;
    const onChoose = vi.fn<CredentialsConnectEngineChoices["onChoose"]>();
    const Choice = (props: FrontendTurnEngineConnectChoiceProps) => {
      choice = props;
      return <button type="button" data-testid="own-computer-choice" disabled={props.isDisabled}>Own computer</button>;
    };
    const engineChoices: CredentialsConnectEngineChoices = {
      engines: [{ id: "own-computer", label: "Own computer", Choice }],
      agentName: "Octo",
      resolveControllerUrl: async () => null,
      onChoose,
    };
    const render = (props: CredentialsConnectModalProps) =>
      act(async () => root.render(<CredentialsConnectModal {...props} engineChoices={engineChoices} />));

    it("lists it before the connections, for the agent it is for, on a phone's width too", async () => {
      for (const desktop of [true, false]) {
        mockDesktopWidth(desktop);
        await act(async () => root.unmount());
        root = createRoot(container);
        await render(createProps());
        const items = [...document.querySelectorAll('[aria-label="Available AI connections"] > li')];
        expect(items[0]?.textContent).toBe("Own computer");
        expect(items.length).toBeGreaterThan(4);
        expect(choice.agentName).toBe("Octo");
      }
    });

    it("is not in the setup of this device's browser, which takes a connection only", async () => {
      await render(createProps({ forDevice: true }));
      expect(document.body.textContent).toContain("Connect your AI");
      expect(document.querySelector('[data-testid="own-computer-choice"]')).toBeNull();
    });

    it("is not among the connections' own steps, nor there without an engine to offer", async () => {
      await render(createProps({ connectModalStep: "openai" }));
      expect(document.querySelector('[data-testid="own-computer-choice"]')).toBeNull();
      await act(async () => root.render(<CredentialsConnectModal {...createProps()} />));
      expect(document.querySelector('[data-testid="own-computer-choice"]')).toBeNull();
      expect(document.querySelectorAll('[aria-label="Available AI connections"] > li').length).toBeGreaterThan(3);
    });

    it("closes once the agent uses it, and stays open when that wasn't saved", async () => {
      const props = createProps();
      await render(props);
      onChoose.mockResolvedValueOnce(false);
      await act(async () => choice.onReady({ claudeCodeLoginId: null }));
      expect(onChoose).toHaveBeenCalledExactlyOnceWith("own-computer", { claudeCodeLoginId: null });
      expect(props.onClose).not.toHaveBeenCalled();
      onChoose.mockResolvedValueOnce(true);
      await act(async () => choice.onReady({ claudeCodeLoginId: null }));
      expect(props.onClose).toHaveBeenCalledOnce();
    });

    it("can't be closed or left for a connection while it is being set up", async () => {
      const props = createProps();
      await render(props);
      const closeButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
      const connection = () => document.querySelector<HTMLElement>('[data-testid="credentials-connect-choice-openai"]');
      expect(closeButton()?.disabled).toBe(false);
      await act(async () => choice.onBusyChange(true));
      expect(closeButton()?.disabled).toBe(true);
      await act(async () => connection()?.click());
      expect(props.onStepChange).not.toHaveBeenCalled();
      await act(async () => choice.onBusyChange(false));
      expect(closeButton()?.disabled).toBe(false);
      await act(async () => connection()?.click());
      expect(props.onStepChange).toHaveBeenCalledWith("openai");
    });
  });

  it("announces a failed connection while keeping its retry action available", async () => {
    const props = createProps({ connectModalStep: "codex", deviceAuthError: "The connection expired. Try again." });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The connection expired. Try again.");
    const connect = document.querySelector<HTMLButtonElement>('[data-testid="credentials-connect-codex"]');
    expect(connect).not.toBeNull();
    await act(async () => connect?.click());
    expect(props.onConnectCodex).toHaveBeenCalledOnce();
  });

  it("shows which spaces will use the subscription and allows opting out before connecting", async () => {
    const onChange = vi.fn();
    const props = createProps({ connectModalStep: "codex", firstChatGptDefault: { selected: true, onChange } });
    const checkbox = () => document.querySelector<HTMLInputElement>('[data-testid="credentials-default-first-chatgpt"]');
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(checkbox()?.checked).toBe(true);
    expect(checkbox()?.closest("label")?.textContent).toContain("all your spaces");
    await act(async () => checkbox()?.click());
    expect(onChange).toHaveBeenCalledWith(false);
    await act(async () => root.render(<CredentialsConnectModal {...props} connectPending />));
    expect(checkbox()?.disabled).toBe(true);
    await act(async () => root.render(<CredentialsConnectModal {...props} signInAgainOf="Existing" />));
    expect(checkbox()).toBeNull();
    await act(async () => root.render(<CredentialsConnectModal {...props} connectModalStep="openai" />));
    expect(checkbox()).toBeNull();
  });

  it("explains the device setup and keeps account setup copy outside this path", async () => {
    const props = createProps({ connectModalStep: "codex" });
    await act(async () => root.render(<CredentialsConnectModal {...props} forDevice />));
    expect(document.body.textContent).toContain("Connect your AI");
    expect(document.body.textContent).toContain("Your default stays the same");
    expect(document.body.textContent).toContain("Instafy stores the imported Codex login on this server");
    expect(document.body.textContent).not.toContain("Use ChatGPT as my default AI");
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.body.textContent).toContain("Add AI connection");
    expect(document.body.textContent).not.toContain("Your default stays the same");
  });

  it("offers only the device sign-in while it signs a ChatGPT sign-in in again", async () => {
    // Desktop's import is available here, and a plain ChatGPT step offers it.
    const props = createProps({ connectModalStep: "codex", signInAgainOf: "Work plan" });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.querySelector('[data-testid="credentials-sign-in-again-note"]')?.textContent).toContain(
      "Sign in to the same ChatGPT account to replace Work plan.",
    );
    expect(document.querySelector('[data-testid="credentials-chatgpt-device-prerequisite"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="credentials-connect-codex-browser-toggle"]')).toBeNull();
    expect(document.querySelector('[data-testid="credentials-codex-auth-json-input"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Use local Codex login");
    expect(document.body.textContent).not.toContain("Desktop found your local Codex login.");
    const signIn = document.querySelector<HTMLButtonElement>('[data-testid="credentials-connect-codex"]')!;
    await act(async () => signIn.click());
    expect(props.onBeginDeviceAuth).toHaveBeenCalledExactlyOnceWith("codex");
    expect(props.onConnectCodex).not.toHaveBeenCalled();

    await act(async () => root.render(<CredentialsConnectModal {...props} signInAgainOf={null} />));
    expect(document.querySelector('[data-testid="credentials-sign-in-again-note"]')).toBeNull();
    expect(document.body.textContent).toContain("Use local Codex login");
  });

  it.each([
    ["a computer", true],
    ["a phone", false],
  ])("says which key a new one replaces, and what it keeps, on %s", async (_case, desktop) => {
    mockDesktopWidth(desktop);
    const heading = () => document.querySelector('[role="dialog"] h2')?.textContent;
    const note = () => document.querySelector('[data-testid="credentials-replace-key-note"]')?.textContent;
    const name = (step: string) =>
      document.querySelector<HTMLInputElement>(`[data-testid="credentials-${step}-label-input"]`)?.placeholder;
    const props = createProps({ replacingKey: { label: "Work key", savedLabel: "Work key" } });

    for (const step of ["openai", "deepseek", "zai", "gemini"] as const) {
      await act(async () => root.render(<CredentialsConnectModal {...props} connectModalStep={step} />));
      expect(heading()).toBe("Replace API key");
      expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Replace API key");
      expect(note()).toBe(
        "Paste a new key to replace Work key. It keeps its name, its agents and whether it is the default.",
      );
      // The name it takes when none is typed. Gemini's step asks for none.
      expect(name(step)).toBe(step === "gemini" ? undefined : "Work key");
    }

    // One saved without a name has none to keep.
    const unnamed = { label: "this connection", savedLabel: null };
    await act(async () => root.render(
      <CredentialsConnectModal {...props} connectModalStep="openai" replacingKey={unnamed} />,
    ));
    expect(note()).toBe(
      "Paste a new key to replace this connection. It keeps its agents and whether it is the default.",
    );
    expect(name("openai")).toBe("OpenAI");

    // A key that replaces nothing is an addition, as before.
    await act(async () => root.render(
      <CredentialsConnectModal {...props} connectModalStep="openai" replacingKey={null} />,
    ));
    expect(heading()).toBe("Add AI connection");
    expect(note()).toBeUndefined();
    expect(name("openai")).toBe("OpenAI");
    await act(async () => root.render(
      <CredentialsConnectModal {...props} connectModalStep="codex" replacingKey={null} signInAgainOf="Work plan" />,
    ));
    expect(heading()).toBe("Sign in again");
  });

  it("keeps the phone key field and selection mounted while its keyboard viewport changes", async () => {
    mockDesktopWidth(false);
    const viewport = Object.assign(new EventTarget(), {
      offsetTop: 0, offsetLeft: 0, width: 390, height: 844, scale: 1,
    });
    vi.stubGlobal("visualViewport", viewport);
    const props = createProps({ connectModalStep: "openai", openaiApiKeyDraft: "test-key-draft" });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    const input = document.querySelector<HTMLInputElement>('[data-testid="credentials-openai-api-key-input"]')!;
    const modal = document.querySelector<HTMLElement>('[role="dialog"]')!.parentElement!;
    await act(async () => {
      input.focus();
      input.setSelectionRange(2, 5);
      Object.assign(viewport, { height: 280, offsetTop: 20 });
      viewport.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("scroll"));
      await new Promise(requestAnimationFrame);
    });
    expect(document.querySelector('[data-testid="credentials-openai-api-key-input"]')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("test-key-draft");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
    expect(modal.style.height).toBe("280px");
    expect(modal.style.top).toBe("20px");
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onConnectApiKey).not.toHaveBeenCalled();
  });

  it.each(["button", "native", "escape"])("uses phone %s Back to leave a provider before closing the picker", async (action) => {
    mockDesktopWidth(false);
    const props = createProps({ connectModalStep: "openai" });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    const dismiss = async () => act(async () => {
      if (action === "native") nativeBackMock.handler?.();
      else if (action === "button") document.querySelector<HTMLButtonElement>('button[aria-label="Back"], button[aria-label="Close"]')!.click();
      else document.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await dismiss();
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => root.render(<CredentialsConnectModal {...props} connectModalStep="picker" />));
    await dismiss();
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("blocks every phone dismissal while verifying a key, then allows Back", async () => {
    mockDesktopWidth(false);
    const props = createProps({ connectModalStep: "openai", apiKeyPendingProvider: "openai" });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    const back = document.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!;
    expect(back.disabled).toBe(true);
    expect(nativeBackMock.enabled).toBe(true);
    await act(async () => {
      back.click();
      nativeBackMock.handler?.();
      document.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(props.onBack).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => root.render(<CredentialsConnectModal {...props} apiKeyPendingProvider={null} />));
    await act(async () => nativeBackMock.handler?.());
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps the API-key action focused and prevents repeat submissions while pending (desktop=%s)", async (isDesktop) => {
    mockDesktopWidth(isDesktop);
    const props = createProps({
      connectModalStep: "openai",
      openaiApiKeyDraft: "review-key",
      onConnectApiKey: vi.fn().mockResolvedValue(false),
    });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    const connect = document.querySelector<HTMLButtonElement>('[data-testid="credentials-openai-connect"]')!;
    await act(async () => {
      connect.focus();
      connect.click();
    });
    expect(props.onConnectApiKey).toHaveBeenCalledOnce();
    await act(async () => root.render(<CredentialsConnectModal {...props} apiKeyPendingProvider="openai" />));
    expect(document.querySelector('[data-testid="credentials-openai-connect"]')).toBe(connect);
    expect(document.activeElement).toBe(connect);
    expect(connect.disabled).toBe(false);
    expect(connect.getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector<HTMLInputElement>('[data-testid="credentials-openai-api-key-input"]')?.disabled).toBe(true);
    await act(async () => connect.click());
    expect(props.onConnectApiKey).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.activeElement).toBe(connect);
    await act(async () => connect.click());
    expect(props.onConnectApiKey).toHaveBeenCalledTimes(2);
  });

  it("presents the private Desktop Codex auth.json path as the preferred local connection", async () => {
    await act(async () => {
      root.render(<CredentialsConnectModal {...createProps({ connectModalStep: "codex" })} />);
    });

    expect(document.body.textContent).toContain("Codex on this computer");
    expect(document.body.textContent).toContain("Desktop found your local Codex login.");
    expect(document.body.textContent).toContain("~/.codex/auth.json");
    expect(document.body.textContent).not.toContain("/home/test");
    expect(document.body.textContent).toContain("Use local Codex login");
    expect(document.body.textContent).not.toContain("Connect via a one-time device login");
  });

  it("falls back to choosing auth.json when Desktop has no default Codex login", async () => {
    const onConnectCodex = vi.fn();
    const onTriggerUpload = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "codex",
            desktopCodexAuthJsonStatus: {
              exists: false,
            },
            onConnectCodex,
            onTriggerUpload,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("No default Codex login found.");
    expect(document.body.textContent).toContain("Desktop only checks ~/.codex/auth.json");
    expect(document.body.textContent).toContain("use browser login instead");
    expect(document.body.textContent).toContain("Import auth.json");
    expect(document.querySelector('[data-testid="credentials-codex-auth-json-upload"]')).toBeNull();

    const chooseButton = document.querySelector<HTMLElement>(
      '[data-testid="credentials-connect-codex"]',
    );
    await act(async () => chooseButton?.click());
    expect(onTriggerUpload).toHaveBeenCalledTimes(1);
    expect(onConnectCodex).not.toHaveBeenCalled();
  });

  it("keeps the default Desktop importer while auth.json status is unknown", async () => {
    const onConnectCodex = vi.fn();
    const onTriggerUpload = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "codex",
            desktopCodexAuthJsonStatus: null,
            onConnectCodex,
            onTriggerUpload,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("Use local Codex login");
    expect(document.body.textContent).toContain(
      "Desktop will import ~/.codex/auth.json when you continue.",
    );

    const connectButton = document.querySelector<HTMLElement>(
      '[data-testid="credentials-connect-codex"]',
    );
    await act(async () => connectButton?.click());
    expect(onConnectCodex).toHaveBeenCalledTimes(1);
    expect(onTriggerUpload).not.toHaveBeenCalled();
  });

  it("offers the guarded browser login as a Desktop fallback", async () => {
    const onBeginDeviceAuth = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "codex",
            onBeginDeviceAuth,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("Use browser login instead");
    expect(document.body.textContent).not.toContain("Before you get a code");

    const toggle = document.querySelector<HTMLElement>(
      '[data-testid="credentials-connect-codex-browser-toggle"]',
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.getAttribute("aria-controls")).toBe(
      "credentials-chatgpt-device-prerequisite",
    );
    await act(async () => toggle?.click());

    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("Before you get a code");
    expect(document.body.textContent).toContain("Settings → Security");
    expect(document.getElementById("credentials-chatgpt-device-prerequisite")).toBeInstanceOf(
      HTMLElement,
    );
    const continueButton = document.querySelector<HTMLElement>(
      '[data-testid="credentials-connect-codex-browser"]',
    );
    await act(async () => continueButton?.click());
    expect(onBeginDeviceAuth).toHaveBeenCalledWith("codex");
  });

  it("describes ChatGPT device login honestly in the provider picker", async () => {
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("ChatGPT login");
    expect(document.body.textContent).toContain("Use your ChatGPT subscription with a one-time device code.");
    expect(document.body.textContent).not.toContain("Recommended for Codex");
  });

  it("offers OpenAI API keys separately from ChatGPT login", async () => {
    const onStepChange = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            onStepChange,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("ChatGPT login");
    expect(document.body.textContent).toContain("OpenAI API key");
    expect(document.body.textContent).toContain("Connect a key from the OpenAI API platform.");

    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-testid="credentials-connect-choice-openai"]')
        ?.click();
    });
    expect(onStepChange).toHaveBeenCalledWith("openai");
  });

  it("shows the ChatGPT security prerequisite before generating a device code", async () => {
    const onBeginDeviceAuth = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            onBeginDeviceAuth,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("Before you get a code");
    expect(document.body.textContent).toContain("Settings → Security");
    expect(document.body.textContent).toContain("workspace admin");
    expect(document.body.textContent).toContain("I’ve enabled it — get a code");

    const button = document.querySelector<HTMLElement>('[data-testid="credentials-connect-codex"]');
    await act(async () => button?.click());
    expect(onBeginDeviceAuth).toHaveBeenCalledWith("codex");
  });

  it("shows a browser import with its storage destination before opening advanced options", async () => {
    mockDesktopWidth(true, true);
    const onTriggerUpload = vi.fn();
    const props = createProps({ canUseDesktopConnect: false, connectModalStep: "codex", onTriggerUpload });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    const upload = document.querySelector<HTMLButtonElement>('[data-testid="credentials-codex-auth-json-upload"]');
    expect(upload?.textContent).toContain("Import auth.json");
    expect(document.body.textContent).toContain("on this server with your account");
    expect(document.getElementById("credentials-codex-advanced-options")).toBeNull();
    await act(async () => upload!.click());
    expect(onTriggerUpload).toHaveBeenCalledOnce();
    await act(async () => root.render(<CredentialsConnectModal {...props} connectPending />));
    expect(upload!.disabled).toBe(true);
  });

  // An import copies one login, which Codex goes on renewing by itself, so
  // either of the two can be signed out when the other renews it.
  const SHARED_LOGIN_NOTE = "Codex keeps using the same login, so if either one stops working, sign in again there.";
  it.each([
    ["Desktop found the local Codex login", true, { exists: true }],
    ["Desktop found no local Codex login", true, { exists: false }],
    ["Desktop has not said whether there is one", true, null],
    ["a browser on a computer imports auth.json", false, null],
  ] as const)("says before an import that Codex keeps using the same login, when %s", async (_case, canUseDesktopConnect, desktopCodexAuthJsonStatus) => {
    mockDesktopWidth(true, true);
    const props = createProps({ connectModalStep: "codex", canUseDesktopConnect, desktopCodexAuthJsonStatus });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.body.textContent).toContain(SHARED_LOGIN_NOTE);
    // Sign in again offers no import, so nothing there is shared.
    await act(async () => root.render(<CredentialsConnectModal {...props} signInAgainOf="Codex on this computer" />));
    expect(document.body.textContent).not.toContain(SHARED_LOGIN_NOTE);
  });

  it("says nothing of a shared login on a phone, which offers no import", async () => {
    mockDesktopWidth(false);
    const props = createProps({ connectModalStep: "codex", canUseDesktopConnect: false, showAdvanced: true });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.body.textContent).not.toContain(SHARED_LOGIN_NOTE);
  });

  it("offers a name directly for another import but never on a device-only replacement", async () => {
    mockDesktopWidth(true, true);
    const props = createProps({ canUseDesktopConnect: false, connectModalStep: "codex", hasCodexLogin: true });
    await act(async () => root.render(<CredentialsConnectModal {...props} />));
    expect(document.getElementById("credentials-codex-label")).not.toBeNull();
    expect(document.body.textContent).toContain("Teammates can see it on the new agent");
    expect(document.querySelector('[data-testid="credentials-codex-advanced-toggle"]')).toBeNull();
    await act(async () => root.render(<CredentialsConnectModal {...props} signInAgainOf="Work" />));
    expect(document.getElementById("credentials-codex-label")).toBeNull();
  });

  it("keeps advanced Codex options structured and accessible", async () => {
    const onShowAdvancedChange = vi.fn();
    const onLabelDraftChange = vi.fn();
    const onTriggerUpload = vi.fn();
    const props = createProps({
      canUseDesktopConnect: true,
      connectModalStep: "codex",
      onShowAdvancedChange,
      onLabelDraftChange,
      onTriggerUpload,
    });

    await act(async () => {
      root.render(<CredentialsConnectModal {...props} />);
    });

    const collapsedToggle = document.querySelector<HTMLElement>(
      '[data-testid="credentials-codex-advanced-toggle"]',
    );
    expect(collapsedToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(collapsedToggle?.getAttribute("aria-controls")).toBe(
      "credentials-codex-advanced-options",
    );
    expect(document.getElementById("credentials-codex-advanced-options")).toBeNull();

    await act(async () => collapsedToggle?.click());
    expect(onShowAdvancedChange).toHaveBeenCalledWith(true);

    await act(async () => {
      root.render(<CredentialsConnectModal {...props} showAdvanced />);
    });

    const expandedToggle = document.querySelector<HTMLElement>(
      '[data-testid="credentials-codex-advanced-toggle"]',
    );
    expect(expandedToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("credentials-codex-advanced-options")).toBeInstanceOf(
      HTMLElement,
    );

    const label = document.querySelector<HTMLLabelElement>(
      'label[for="credentials-codex-label"]',
    );
    const labelInput = document.querySelector<HTMLInputElement>(
      '[data-testid="credentials-codex-label-input"]',
    );
    expect(label?.textContent).toContain("Imported connection label (optional)");
    expect(label?.htmlFor).toBe(labelInput?.id);

    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeValueSetter?.call(labelInput, "Work");
      labelInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onLabelDraftChange).toHaveBeenCalledWith("Work");

    const chooseAuthJson = document.querySelector<HTMLElement>(
      '[data-testid="credentials-codex-auth-json-upload"]',
    );
    await act(async () => chooseAuthJson?.click());
    expect(onTriggerUpload).toHaveBeenCalledTimes(1);

    const fileInput = document.querySelector<HTMLInputElement>(
      '[data-testid="credentials-codex-auth-json-input"]',
    );
    expect(fileInput?.accept).toBe("application/json,.json");
  });

  it("guides phone users to Desktop instead of asking them to find auth.json", async () => {
    mockDesktopWidth(false);

    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            showAdvanced: true,
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("Continue on your computer");
    expect(document.body.textContent).toContain(
      "Download Instafy Desktop to connect Codex once, then use it on this phone.",
    );
    expect(document.body.textContent).not.toContain("auth.json");
    expect(document.body.textContent).toContain("Open Desktop setup");
    expect(
      document.querySelector('[data-testid="credentials-codex-desktop-install"]'),
    ).toBeInstanceOf(HTMLElement);
    expect(
      document.querySelector('[data-testid="credentials-codex-auth-json-upload"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="credentials-codex-label-input"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="credentials-codex-auth-json-input"]'),
    ).toBeNull();
  });

  it("uses Android Back to navigate one wizard level before closing", async () => {
    const onBack = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "codex",
            onBack,
            onClose,
          })}
        />,
      );
    });

    expect(nativeBackMock.enabled).toBe(true);
    act(() => nativeBackMock.handler?.());
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "picker",
            onBack,
            onClose,
          })}
        />,
      );
    });
    act(() => nativeBackMock.handler?.());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lays out device login as two steps, one status row and one quiet line", async () => {
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            deviceAuthProvider: "codex",
            deviceAuthSession: pendingDeviceSession(),
          })}
        />,
      );
    });

    const card = document.querySelector('[data-testid="credentials-codex-device-login"]');
    expect(card?.textContent).toContain("Approve Instafy on OpenAI's site. This finishes by itself.");
    const steps = Array.from(card?.querySelectorAll("ol > li") ?? []);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.textContent).toContain("Open this page, in any browser");
    expect(steps[1]?.textContent).toContain("Enter this code there");
    // The page as people type it into any browser, and the code.
    expect(
      document.querySelector('[data-testid="credentials-codex-device-login-url"]')?.textContent,
    ).toBe("auth.openai.com/codex/device");
    expect(document.querySelector('[data-testid="credentials-codex-device-code"]')?.textContent).toBe(
      "ABCD-EFGH",
    );
    // One filled action, named for the host it opens.
    expect(
      document.querySelector<HTMLButtonElement>('button[aria-label="Open auth.openai.com"]')?.textContent,
    ).toContain("Open");
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Waiting for approval…");
    // The countdown updates every second; it sits next to the live announcement, not inside it.
    expect(card?.textContent).toMatch(/\d+:\d{2} left/);
    expect(document.querySelector('[role="status"]')?.textContent).not.toContain("left");
    expect(card?.textContent).toContain(
      "Use this code only on auth.openai.com. OpenAI may email you its own sign-in code first.",
    );
    expect(card?.textContent).not.toContain("—");
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("copies the link and the code, with visible instructions if the browser blocks both methods", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const execCommand = vi.fn(() => false);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
    try {
      await act(async () => {
        root.render(
          <CredentialsConnectModal
            {...createProps({
              canUseDesktopConnect: false,
              connectModalStep: "codex",
              deviceAuthProvider: "codex",
              deviceAuthSession: pendingDeviceSession({ sessionId: "session-copy" }),
            })}
          />,
        );
      });
      // The dialog focuses itself as it opens (react-aria's useDialog). After an
      // earlier test's click leaves react-aria's input mode "virtual", that focus
      // waits one animation frame, and jsdom's focus() collapses the page's
      // selection (browsers keep it), so a copy made before that frame lost its
      // selected text: this test failed now and then. A person cannot press
      // Copy before the dialog has opened, so the test lets it open first.
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
      const copyLink = document.querySelector<HTMLButtonElement>('button[aria-label="Copy login link"]');
      const copyCode = document.querySelector<HTMLButtonElement>('button[aria-label="Copy device code"]');
      expect(copyLink?.textContent).toBe("Copy");

      await act(async () => copyLink?.click());
      expect(writeText).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
      expect(copyLink?.textContent).toBe("Copied");
      expect(copyCode?.textContent).toBe("Copy");
      await act(async () => copyCode?.click());
      expect(writeText).toHaveBeenLastCalledWith(pendingDeviceSession().userCode);
      expect(execCommand).not.toHaveBeenCalled();
      expect(copyCode?.textContent).toBe("Copied");
      const feedback = document.querySelector('[data-testid="credentials-codex-device-login"] > [aria-live="polite"]');
      expect(feedback?.textContent).toBe("Device code copied.");

      // An embedded browser refuses the clipboard write: the text is selected
      // for a keyboard copy or a long press, with no error block.
      writeText.mockRejectedValueOnce(new Error("Clipboard write blocked"));
      await act(async () => copyLink?.click());
      expect(copyLink?.textContent).toBe("Selected");
      expect(window.getSelection()?.toString()).toBe("auth.openai.com/codex/device");
      expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
      expect(feedback?.classList.contains("sr-only")).toBe(false);
      expect(feedback?.textContent).toContain("selected link");

      writeText.mockRejectedValueOnce(new Error("Clipboard write blocked"));
      execCommand.mockImplementationOnce(() => { throw new Error("Copy disabled"); });
      await act(async () => copyCode?.click());
      expect(execCommand).toHaveBeenCalledTimes(2);
      expect(document.querySelector('[role="dialog"] textarea')).toBeNull();
      expect(copyCode?.textContent).toBe("Selected");
      expect(copyLink?.textContent).toBe("Copy");
      expect(window.getSelection()?.toString()).toBe("ABCD-EFGH");
      expect(feedback?.textContent).toContain("selected code");
      expect(feedback?.textContent).toContain("Ctrl+C");
      expect(feedback?.textContent).toContain("touch and hold");
      for (const testId of ["credentials-codex-device-code", "credentials-codex-device-login-url"]) {
        expect(document.querySelector(`[data-testid="${testId}"]`)?.className).toContain("select-all");
      }

      // Some embedded views also restrict scripted selection.
      writeText.mockRejectedValueOnce(new Error("Clipboard write blocked"));
      const getSelection = vi.spyOn(window, "getSelection").mockReturnValue(null);
      try {
        await act(async () => copyCode?.click());
        expect(copyCode?.textContent).toBe("Copy");
        expect(feedback?.textContent).toContain("Select the code and copy it manually.");
      } finally {
        getSelection.mockRestore();
      }
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      Reflect.deleteProperty(document, "execCommand");
      window.getSelection()?.removeAllRanges();
    }
  });

  it("falls back inside the dialog on a denied or unavailable clipboard and restores focus", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard write blocked"));
    const copied: string[] = [];
    const execCommand = vi.fn((command: string) => {
      const field = document.activeElement;
      if (command !== "copy" || !(field instanceof HTMLTextAreaElement) || !field.closest('[role="dialog"]')) {
        return false;
      }
      copied.push(field.value.slice(field.selectionStart, field.selectionEnd));
      return true;
    });
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
    try {
      const session = pendingDeviceSession();
      const props = createProps({
        canUseDesktopConnect: false,
        connectModalStep: "codex",
        deviceAuthProvider: "codex",
        deviceAuthSession: session,
      });
      await act(async () => root.render(<CredentialsConnectModal {...props} />));
      const copyCode = document.querySelector<HTMLButtonElement>('button[aria-label="Copy device code"]')!;
      const copyLink = document.querySelector<HTMLButtonElement>('button[aria-label="Copy login link"]')!;
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        copyCode.focus();
      });
      await act(async () => copyCode.click());
      expect(copied).toEqual([session.userCode]);
      expect(copyCode.textContent).toBe("Copied");
      expect(document.activeElement).toBe(copyCode);
      expect(document.querySelector("textarea")).toBeNull();

      Reflect.deleteProperty(navigator, "clipboard");
      await act(async () => copyLink.click());
      expect(copied).toEqual([session.userCode, session.verificationUrl]);
      expect(copyLink.textContent).toBe("Copied");
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("keeps a non-https login link out of the card and the clipboard", async () => {
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            deviceAuthProvider: "codex",
            deviceAuthSession: pendingDeviceSession({
              sessionId: "session-http",
              verificationUrl: "http://auth.openai.com/codex/device",
            }),
          })}
        />,
      );
    });

    expect(document.querySelector('button[aria-label="Copy login link"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="credentials-codex-device-login-url"]')?.textContent,
    ).toBe("auth.openai.com");
    expect(document.querySelector('button[aria-label="Open auth.openai.com"]')).toBeInstanceOf(
      HTMLButtonElement,
    );
    expect(document.body.textContent).toContain("ABCD-EFGH");
  });

  const expired = "The code expired. Get a new one to try again.";
  const otherError = "Could not load connections.";
  it.each([
    { deviceAuthError: null, alerts: [expired] },
    { deviceAuthError: expired, alerts: [expired] },
    { deviceAuthError: otherError, alerts: [otherError, expired] },
  ])("shows each distinct device login error once with flow error $deviceAuthError", async ({ deviceAuthError, alerts }) => {
    const onBeginDeviceAuth = vi.fn();
    const onCancelDeviceAuthSession = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            deviceAuthProvider: "codex",
            deviceAuthSession: pendingDeviceSession({
              sessionId: "session-expired",
              status: "failed",
              error: expired,
            }),
            deviceAuthError,
            onBeginDeviceAuth,
            onCancelDeviceAuthSession,
          })}
        />,
      );
    });

    expect(Array.from(document.querySelectorAll('[role="alert"]'), (node) => node.textContent)).toEqual(alerts);
    expect(
      document.querySelector('[data-testid="credentials-codex-device-login"] [role="alert"]')?.textContent,
    ).toBe(expired);
    // A dead code is not offered for copying.
    expect(document.body.textContent).not.toContain("ABCD-EFGH");
    expect(document.querySelector('button[aria-label="Copy device code"]')).toBeNull();
    const button = (label: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (candidate) => candidate.textContent?.trim() === label,
      );
    await act(async () => button("Try again")?.click());
    expect(onBeginDeviceAuth).toHaveBeenCalledWith("codex");
    await act(async () => button("Back")?.click());
    expect(onCancelDeviceAuthSession).toHaveBeenCalledTimes(1);
  });

  it("offers no code when ChatGPT device-code login is off", async () => {
    // The controller's answer to OpenAI's 403 while polling.
    const refusal =
      "ChatGPT device-code login is not enabled. Enable it in ChatGPT Settings → Security, or ask your workspace admin to allow it in workspace permissions, then generate a new code.";
    const onBeginDeviceAuth = vi.fn();
    const onCancelDeviceAuthSession = vi.fn();
    const onConnectCodex = vi.fn();
    const refusedSession = {
      sessionId: "session-refused",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGH",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      pollIntervalSeconds: 5,
      status: "failed" as const,
      error: refusal,
    };
    const render = async (overrides: Partial<CredentialsConnectModalProps>) => {
      await act(async () => {
        root.render(
          <CredentialsConnectModal
            {...createProps({
              connectModalStep: "codex",
              deviceAuthProvider: "codex",
              deviceAuthError: refusal,
              deviceAuthSession: refusedSession,
              onBeginDeviceAuth,
              onCancelDeviceAuthSession,
              onConnectCodex,
              ...overrides,
            })}
          />,
        );
      });
    };
    const button = (label: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (candidate) => candidate.textContent?.trim() === label,
      );
    const expectNoUnusableCode = () => {
      const notice = document.querySelector('[data-testid="credentials-chatgpt-device-code-disabled"]');
      expect(notice).toBeInstanceOf(HTMLElement);
      expect(notice?.textContent).toContain("turn on device-code authorization");
      expect(notice?.textContent).toContain("Settings, then Security");
      expect(document.body.textContent).not.toContain("ABCD-EFGH");
      expect(document.querySelector('button[aria-label="Copy device code"]')).toBeNull();
      expect(document.querySelector('button[aria-label="Open auth.openai.com"]')).toBeNull();
      expect(document.querySelector('[data-testid="credentials-codex-device-login-url"]')).toBeNull();
      expect(document.body.textContent).not.toMatch(/\d+:\d{2} left/);
      // The raw refusal is not repeated above the card.
      expect(document.body.textContent).not.toContain("generate a new code");
      expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(button("Try again")).toBeInstanceOf(HTMLButtonElement);
      expect(button("Back")).toBeInstanceOf(HTMLButtonElement);
      // Advanced options keep auth.json and, on Desktop, the local login.
      expect(
        document.querySelector('[data-testid="credentials-codex-advanced-toggle"]'),
      ).toBeInstanceOf(HTMLButtonElement);
    };

    // Desktop: the local Codex login stays usable next to the explanation.
    await render({ canUseDesktopConnect: true, showAdvanced: true });
    expectNoUnusableCode();
    expect(
      document.querySelector('[data-testid="credentials-codex-auth-json-upload"]'),
    ).toBeInstanceOf(HTMLButtonElement);
    const localLogin = document.querySelector<HTMLButtonElement>(
      '[data-testid="credentials-connect-codex"]',
    );
    expect(localLogin?.textContent).toBe("Use local Codex login");
    expect(localLogin?.disabled).toBe(false);
    await act(async () => localLogin?.click());
    expect(onConnectCodex).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("Use browser login instead");

    await act(async () => button("Try again")?.click());
    expect(onBeginDeviceAuth).toHaveBeenCalledWith("codex");
    await act(async () => button("Back")?.click());
    expect(onCancelDeviceAuthSession).toHaveBeenCalledTimes(1);

    // Refused before a code was issued: the same card, not the "get a code"
    // steps, in the browser and on Desktop.
    await render({ canUseDesktopConnect: false, deviceAuthSession: null });
    expectNoUnusableCode();
    expect(document.body.textContent).not.toContain("Before you get a code");
    await render({ canUseDesktopConnect: true, deviceAuthSession: null });
    expectNoUnusableCode();
    expect(document.body.textContent).not.toContain("Use browser login instead");
    expect(document.body.textContent).not.toContain("Desktop found your local Codex login.");
  });

  it("labels post-login finalization without offering another device login", async () => {
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            deviceAuthCompleting: true,
            deviceAuthProvider: "codex",
            deviceAuthSession: {
              sessionId: "session-finalizing",
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "ABCD-EFGH",
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              pollIntervalSeconds: 5,
              status: "pending",
            },
          })}
        />,
      );
    });

    expect(document.body.textContent).toContain("Approved. Checking the connection…");
    expect(document.body.textContent).not.toContain("Waiting for approval");
    expect(document.body.textContent).not.toContain("Try again");
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Back"]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.disabled).toBe(true);
    const cancelButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (candidate) => candidate.textContent?.trim() === "Cancel",
    );
    expect(cancelButton?.disabled).toBe(true);
    const onBack = vi.fn();
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            canUseDesktopConnect: false,
            connectModalStep: "codex",
            deviceAuthCompleting: true,
            deviceAuthProvider: "codex",
            deviceAuthSession: {
              sessionId: "session-finalizing",
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "ABCD-EFGH",
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              pollIntervalSeconds: 5,
              status: "pending",
            },
            onBack,
            onClose,
          })}
        />,
      );
    });
    act(() => nativeBackMock.handler?.());
    expect(onBack).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the API-key modal open when credential verification fails", async () => {
    const onClose = vi.fn();
    const onConnectApiKey = vi.fn().mockResolvedValue(false);
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "deepseek",
            deepseekApiKeyDraft: "invalid-key",
            onClose,
            onConnectApiKey,
          })}
        />,
      );
    });

    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-testid="credentials-deepseek-connect"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onConnectApiKey).toHaveBeenCalledWith("deepseek");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("submits the OpenAI API-key card through the shared verified-key flow", async () => {
    const onClose = vi.fn();
    const onConnectApiKey = vi.fn().mockResolvedValue(true);
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "openai",
            openaiApiKeyDraft: "valid-key",
            onClose,
            onConnectApiKey,
          })}
        />,
      );
    });

    expect(document.querySelector('[data-testid="credentials-openai-card"]')).toBeInstanceOf(
      HTMLElement,
    );
    expect(document.body.textContent).toContain("Get a key");
    const apiKeyInput = document.querySelector<HTMLInputElement>(
      '[data-testid="credentials-openai-api-key-input"]',
    );
    expect(apiKeyInput).toBeInstanceOf(HTMLInputElement);
    expect(apiKeyInput?.type).toBe("password");
    expect(apiKeyInput?.autocomplete).toBe("off");
    expect(apiKeyInput?.getAttribute("data-1p-ignore")).toBe("true");

    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-testid="credentials-openai-connect"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onConnectApiKey).toHaveBeenCalledWith("openai");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes the API-key modal only after credential verification succeeds", async () => {
    const onClose = vi.fn();
    const onConnectApiKey = vi.fn().mockResolvedValue(true);
    await act(async () => {
      root.render(
        <CredentialsConnectModal
          {...createProps({
            connectModalStep: "deepseek",
            deepseekApiKeyDraft: "valid-key",
            onClose,
            onConnectApiKey,
          })}
        />,
      );
    });

    await act(async () => {
      document
        .querySelector<HTMLElement>('[data-testid="credentials-deepseek-connect"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onConnectApiKey).toHaveBeenCalledWith("deepseek");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
