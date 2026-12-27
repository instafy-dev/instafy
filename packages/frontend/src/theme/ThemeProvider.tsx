import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Capacitor } from "@capacitor/core";

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type ChatTextSize = "14" | "16";

const THEME_STORAGE_KEY = "instafy.themeMode";
const CHAT_TEXT_SIZE_KEY = "instafy.chatTextSize";
const NATIVE_STATUS_BAR_BACKGROUND = {
  light: "#ffffff",
  dark: "#181818",
} satisfies Record<ResolvedTheme, string>;
/**
 * The browser and installed-PWA chrome (`<meta name="theme-color">`): brand
 * paper in light and the dark canvas in dark, so the bar above the page is
 * the page's own surface. index.html declares one tag per color scheme and
 * its inline script applies the stored theme before first paint; this keeps
 * both tags on the app's resolved theme when it differs from the OS one.
 */
const BROWSER_THEME_COLOR = {
  light: "#ffffff",
  dark: "#141414",
} satisfies Record<ResolvedTheme, string>;

function syncBrowserThemeColor(theme: ResolvedTheme) {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.setAttribute("content", BROWSER_THEME_COLOR[theme]);
  }
}

interface ThemeContextValue {
  themeMode: ThemeMode;
  resolvedTheme: ResolvedTheme;
  setThemeMode: (mode: ThemeMode) => void;
  chatTextSize: ChatTextSize;
  setChatTextSize: (size: ChatTextSize) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readChatTextSize(): ChatTextSize {
  try {
    return window.localStorage.getItem(CHAT_TEXT_SIZE_KEY) === "16" ? "16" : "14";
  } catch {
    return "14";
  }
}

function readStoredThemeMode(): ThemeMode {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return "system";
    }
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) {
      return "system";
    }
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "light" || trimmed === "dark" || trimmed === "system") {
      return trimmed;
    }
    return "system";
  } catch {
    return "system";
  }
}

function writeStoredThemeMode(mode: ThemeMode) {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    if (mode === "system") {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // ignore storage failures
  }
}

function resolveSystemTheme(): ResolvedTheme {
  try {
    if (typeof window === "undefined" || !window.matchMedia) {
      return "light";
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode === "dark") {
    return "dark";
  }
  if (mode === "light") {
    return "light";
  }
  return resolveSystemTheme();
}

function applyResolvedTheme(theme: ResolvedTheme) {
  try {
    if (typeof document === "undefined") {
      return;
    }
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.style.colorScheme = theme;
    syncBrowserThemeColor(theme);
    if (Capacitor.isNativePlatform()) {
      void import("@capacitor/status-bar")
        .then(({ StatusBar, Style }) =>
          Promise.all([
            StatusBar.setStyle({ style: theme === "dark" ? Style.Dark : Style.Light }),
            StatusBar.setBackgroundColor({ color: NATIVE_STATUS_BAR_BACKGROUND[theme] }),
          ]),
        )
        .catch(() => undefined);
    }
  } catch {
    // ignore DOM failures
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => readStoredThemeMode());
  const [chatTextSize, setChatTextSizeState] = useState(readChatTextSize);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => resolveTheme(themeMode));
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
  }, []);

  const setChatTextSize = useCallback((size: ChatTextSize) => {
    setChatTextSizeState(size);
    try {
      if (size === "14") window.localStorage.removeItem(CHAT_TEXT_SIZE_KEY);
      else window.localStorage.setItem(CHAT_TEXT_SIZE_KEY, size);
    } catch {
      // The preference still applies for this session when storage is unavailable.
    }
  }, []);

  useEffect(() => {
    const nextResolved = resolveTheme(themeMode);
    setResolvedTheme(nextResolved);
    applyResolvedTheme(nextResolved);
    writeStoredThemeMode(themeMode);

    if (themeMode !== "system") {
      return;
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      const updated = resolveSystemTheme();
      setResolvedTheme(updated);
      applyResolvedTheme(updated);
    };

    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [themeMode]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || typeof window === "undefined") {
      return;
    }

    let disposed = false;
    let frameId: number | null = null;
    let appStateListener: { remove: () => Promise<void> } | undefined;
    const reapplyNativeTheme = () => {
      frameId = null;
      if (!disposed) {
        applyResolvedTheme(resolvedThemeRef.current);
      }
    };
    const scheduleNativeThemeReapply = () => {
      if (disposed || frameId !== null) {
        return;
      }
      if (typeof window.requestAnimationFrame === "function") {
        frameId = window.requestAnimationFrame(reapplyNativeTheme);
      } else {
        reapplyNativeTheme();
      }
    };

    // iOS reapplies static StatusBar config whenever the Capacitor view
    // reappears. Its WebView then regains focus, so restore the live theme.
    window.addEventListener("focus", scheduleNativeThemeReapply);
    // Android resets its core system-bar appearance during configuration
    // changes; the following WebView resize occurs after that reset.
    window.addEventListener("resize", scheduleNativeThemeReapply);
    void import("@capacitor/app")
      .then(({ App }) =>
        App.addListener("appStateChange", ({ isActive }) => {
          if (isActive) {
            scheduleNativeThemeReapply();
          }
        }),
      )
      .then((listener) => {
        if (disposed) {
          void listener.remove();
          return;
        }
        appStateListener = listener;
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      window.removeEventListener("focus", scheduleNativeThemeReapply);
      window.removeEventListener("resize", scheduleNativeThemeReapply);
      if (frameId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frameId);
      }
      void appStateListener?.remove();
    };
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      themeMode,
      resolvedTheme,
      setThemeMode,
      chatTextSize,
      setChatTextSize,
    }),
    [resolvedTheme, setThemeMode, themeMode, chatTextSize, setChatTextSize],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

// Standalone message previews also render outside the app's ThemeProvider.
export function useChatTextSize(): ChatTextSize {
  return useContext(ThemeContext)?.chatTextSize ?? "14";
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}
