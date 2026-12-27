// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "../../../../theme/ThemeProvider";
import { PersonalAppearanceSettings } from "../PersonalAppearanceSettings";

describe("Personal appearance", () => {
  let root: Root;
  let container: HTMLDivElement;
  let systemDark: boolean;
  const systemListeners = new Set<() => void>();

  function Harness() {
    return <ThemeProvider>
      <PersonalAppearanceSettings />
    </ThemeProvider>;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    systemDark = false;
    systemListeners.clear();
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      get matches() { return query === "(prefers-color-scheme: dark)" && systemDark; },
      media: query,
      addEventListener: (_type: string, listener: () => void) => { if (query === "(prefers-color-scheme: dark)") systemListeners.add(listener); },
      removeEventListener: (_type: string, listener: () => void) => systemListeners.delete(listener),
    })));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.localStorage.clear();
    document.documentElement.classList.remove("dark");
    document.documentElement.style.colorScheme = "";
    vi.unstubAllGlobals();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const themeOption = (mode: string) => container.querySelector<HTMLLabelElement>(`[data-testid="profile-preference-theme-${mode}"]`)!;
  const sizeOption = (size: string) => container.querySelector<HTMLLabelElement>(`[data-testid="profile-preference-chat-size-${size}"]`)!;

  it("applies and persists theme changes immediately through the existing ThemeProvider", async () => {
    await act(async () => root.render(<Harness />));
    expect(themeOption("system").querySelector("input")?.checked).toBe(true);
    await act(async () => themeOption("dark").click());
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem("instafy.themeMode")).toBe("dark");
    expect(themeOption("dark").querySelector("input")?.checked).toBe(true);
    await act(async () => themeOption("light").click());
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(window.localStorage.getItem("instafy.themeMode")).toBe("light");
  });

  it("shows an existing saved preference and returns to following System without another save action", async () => {
    window.localStorage.setItem("instafy.themeMode", "dark");
    await act(async () => root.render(<Harness />));
    expect(themeOption("dark").querySelector("input")?.checked).toBe(true);
    await act(async () => themeOption("system").click());
    expect(window.localStorage.getItem("instafy.themeMode")).toBeNull();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    await act(async () => {
      systemDark = true;
      systemListeners.forEach(listener => listener());
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(themeOption("system").querySelector("input")?.checked).toBe(true);
  });

  it("defaults to 14px, remembers 16px across mounts and resets independently of theme", async () => {
    await act(async () => root.render(<Harness />));
    expect(sizeOption("14").querySelector("input")?.checked).toBe(true);
    await act(async () => sizeOption("16").click());
    await act(async () => themeOption("dark").click());
    expect(window.localStorage.getItem("instafy.chatTextSize")).toBe("16");

    await act(async () => root.render(<Harness key="reopened" />));
    expect(sizeOption("16").querySelector("input")?.checked).toBe(true);
    await act(async () => sizeOption("14").click());
    expect(window.localStorage.getItem("instafy.chatTextSize")).toBeNull();
    expect(themeOption("dark").querySelector("input")?.checked).toBe(true);
  });

  it("ignores an unknown chat size and lets the reader resize even when storage is blocked", async () => {
    window.localStorage.setItem("instafy.chatTextSize", "18");
    await act(async () => root.render(<Harness />));
    expect(sizeOption("14").querySelector("input")?.checked).toBe(true);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    try {
      await act(async () => sizeOption("16").click());
      expect(sizeOption("16").querySelector("input")?.checked).toBe(true);
    } finally {
      write.mockRestore();
    }
  });

  it("keeps the retired file-saving checkbox out of Appearance", async () => {
    await act(async () => root.render(<Harness />));
    expect(container.querySelector('[data-testid="personal-appearance-settings"] input[type="checkbox"]')).toBeNull();
    expect(container.textContent).not.toMatch(/auto-save/i);
  });
});
