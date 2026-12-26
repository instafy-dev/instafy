import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { WorkspaceGitReviewSource } from "../workspace/gitReviewTypes";
import { useMobileSidebarHistory } from "./useMobileSidebarHistory";
import { useNativeBackButtonAction } from "../native/useNativeBackButtonAction";
import { useSidebarToggleFocus } from "./studio/useSidebarToggleFocus";

export type LeftDrawerPanel = "history" | "files" | "sourceControl" | "workspaces";

const LEFT_DRAWER_WIDTH_STORAGE_NAME = "instafy.leftDrawer.width.v1";
const SIDEBAR_COLLAPSED_STORAGE_NAME = "instafy.sidebar.collapsed.v1";
const LEFT_DRAWER_DEFAULT_WIDTH = 352;

export function readStoredSidebarCollapsed(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    const stored = window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_NAME);
    // Show team/space navigation on a first wide-screen visit. A saved choice wins.
    return stored === null ? false : stored === "1";
  } catch {
    return false;
  }
}

export function writeStoredSidebarCollapsed(collapsed: boolean): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_NAME, collapsed ? "1" : "0");
  } catch {
    // Storage can be unavailable (private mode, quota); the preference just
    // won't survive the reload.
  }
}
const LEFT_DRAWER_MIN_WIDTH = 280;
const LEFT_DRAWER_MAX_WIDTH = 560;

function clampLeftDrawerWidth(value: number): number {
  if (!Number.isFinite(value)) {
    return LEFT_DRAWER_DEFAULT_WIDTH;
  }
  return Math.min(LEFT_DRAWER_MAX_WIDTH, Math.max(LEFT_DRAWER_MIN_WIDTH, Math.round(value)));
}

interface UseStudioLayoutChromeStateParams {
  conversationWorkspace?: boolean;
  isLargeScreen: boolean;
  /** Which server chat the open one was, once the controller has refused it. */
  lostChatId?: string;
  scopeKey?: string | null;
}

export function shouldDismissLeftDrawerForKeydown(
  event: Pick<KeyboardEvent, "defaultPrevented" | "key">,
): boolean {
  return event.key === "Escape" && !event.defaultPrevented;
}

export function useStudioLayoutChromeState({
  isLargeScreen,
  conversationWorkspace = false,
  lostChatId,
  scopeKey = null,
}: UseStudioLayoutChromeStateParams) {
  const { mobileSidebarOpen, setMobileSidebarOpen, mobileSidebarNavigation, runAfterSidebarClose } =
    useMobileSidebarHistory({ enabled: !isLargeScreen, scopeKey });
  const backMobileSidebar = mobileSidebarNavigation.back;
  useNativeBackButtonAction(mobileSidebarOpen, backMobileSidebar, 10);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(() =>
    readStoredSidebarCollapsed(),
  );
  // Remember the rail preference: it used to reset to collapsed on every
  // reload, so anyone who works expanded re-opened it every session.
  const setSidebarCollapsed = useCallback(
    (update: boolean | ((current: boolean) => boolean)) => {
      setSidebarCollapsedState((current) => {
        const next = typeof update === "function" ? update(current) : update;
        writeStoredSidebarCollapsed(next);
        return next;
      });
    },
    [],
  );
  const [leftDrawer, setLeftDrawer] = useState<null | LeftDrawerPanel>(null);
  const prepareSidebarToggleFocus = useSidebarToggleFocus(isLargeScreen, sidebarCollapsed);
  const toggleSidebar = useCallback(() => {
    if (isLargeScreen) {
      prepareSidebarToggleFocus();
      setSidebarCollapsed((previous) => !previous);
      return;
    }
    // Navigation overlays the current destination. Clearing leftDrawer here
    // rewrites its URL and discards the drawer's same-destination history entry.
    setMobileSidebarOpen((previous) => !previous);
  }, [isLargeScreen, prepareSidebarToggleFocus, setMobileSidebarOpen, setSidebarCollapsed]);
  const [mobileGitReviewSheet, setMobileGitReviewSheet] = useState<WorkspaceGitReviewSource | null>(null);
  const openMobileGitReview = useCallback((review: WorkspaceGitReviewSource) => {
    // History covers the workspace on compact screens. Replace it with the
    // same review sheet as chat so no hidden tab or extra Back step is created.
    setLeftDrawer(null);
    setMobileGitReviewSheet(review);
  }, []);
  // Compact screens show a review in this sheet, not in a tab. It goes with a
  // lost chat like the tabs beside it do (WorkspaceTabsProvider).
  useEffect(() => {
    if (lostChatId) setMobileGitReviewSheet(null);
  }, [lostChatId]);
  const drawerWidthStorageName = conversationWorkspace ? "instafy.conversationWorkspace.drawerWidth" : LEFT_DRAWER_WIDTH_STORAGE_NAME;
  const defaultDrawerWidth = conversationWorkspace ? 280 : LEFT_DRAWER_DEFAULT_WIDTH;
  const [leftDrawerWidth, setLeftDrawerWidth] = useState<number>(() => {
    if (typeof window === "undefined") {
      return defaultDrawerWidth;
    }
    try {
      const stored = window.localStorage.getItem(drawerWidthStorageName);
      if (!stored) {
        return defaultDrawerWidth;
      }
      const parsed = Number.parseInt(stored, 10);
      return clampLeftDrawerWidth(parsed);
    } catch {
      return defaultDrawerWidth;
    }
  });
  const [leftDrawerResizing, setLeftDrawerResizing] = useState(false);
  const leftDrawerResizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);
  const [filesExplorerPortalTarget, setFilesExplorerPortalTarget] = useState<HTMLDivElement | null>(null);
  const [workspaceSwitcherPortalTarget, setWorkspaceSwitcherPortalTarget] = useState<HTMLDivElement | null>(null);

  const handleFilesExplorerPortalRef = useCallback((node: HTMLDivElement | null) => {
    setFilesExplorerPortalTarget((current) => (current === node ? current : node));
  }, []);

  const handleWorkspaceSwitcherPortalRef = useCallback((node: HTMLDivElement | null) => {
    setWorkspaceSwitcherPortalTarget((current) => (current === node ? current : node));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    try {
      window.localStorage.setItem(
        drawerWidthStorageName,
        String(clampLeftDrawerWidth(leftDrawerWidth)),
      );
    } catch {
      // ignore storage failures
    }
  }, [drawerWidthStorageName, leftDrawerWidth]);

  const stopLeftDrawerResize = useCallback(() => {
    leftDrawerResizeRef.current = null;
    setLeftDrawerResizing(false);
    if (typeof document === "undefined") {
      return;
    }
    document.body.style.removeProperty("cursor");
    document.body.style.removeProperty("user-select");
  }, []);

  useEffect(() => {
    if (!leftDrawerResizing) {
      return;
    }
    const handlePointerMove = (event: PointerEvent) => {
      const state = leftDrawerResizeRef.current;
      if (!state || state.pointerId !== event.pointerId) {
        return;
      }
      const delta = event.clientX - state.startX;
      const next = clampLeftDrawerWidth(state.startWidth + delta);
      setLeftDrawerWidth((current) => (current === next ? current : next));
    };
    const handlePointerEnd = (event: PointerEvent) => {
      const state = leftDrawerResizeRef.current;
      if (!state || state.pointerId !== event.pointerId) {
        return;
      }
      stopLeftDrawerResize();
    };
    const handleWindowBlur = () => {
      stopLeftDrawerResize();
    };
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [leftDrawerResizing, stopLeftDrawerResize]);

  useEffect(() => {
    if (isLargeScreen && leftDrawer) {
      return;
    }
    stopLeftDrawerResize();
  }, [isLargeScreen, leftDrawer, stopLeftDrawerResize]);

  const handleLeftDrawerResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!isLargeScreen || !leftDrawer) {
        return;
      }
      leftDrawerResizeRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: leftDrawerWidth,
      };
      setLeftDrawerResizing(true);
      if (typeof document !== "undefined") {
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
      }
      event.preventDefault();
    },
    [isLargeScreen, leftDrawer, leftDrawerWidth],
  );

  useEffect(() => {
    if (!mobileSidebarOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shouldDismissLeftDrawerForKeydown(event)) {
        backMobileSidebar();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [backMobileSidebar, mobileSidebarOpen]);

  useEffect(() => {
    // A mobile workspace URL has its own route-aware dismissal owner. Let it
    // pop/replace the visit rather than clearing UI state beneath the route.
    if (!leftDrawer || mobileSidebarOpen || (!isLargeScreen && leftDrawer === "workspaces")) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shouldDismissLeftDrawerForKeydown(event)) {
        setLeftDrawer(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isLargeScreen, leftDrawer, mobileSidebarOpen]);

  return {
    filesExplorerPortalTarget,
    handleFilesExplorerPortalRef,
    workspaceSwitcherPortalTarget,
    handleWorkspaceSwitcherPortalRef,
    leftDrawer,
    leftDrawerResizing,
    leftDrawerWidth,
    mobileGitReviewSheet,
    openMobileGitReview,
    mobileSidebarOpen,
    mobileSidebarNavigation,
    runAfterSidebarClose,
    setLeftDrawer,
    setMobileGitReviewSheet,
    setMobileSidebarOpen,
    setSidebarCollapsed,
    toggleSidebar,
    sidebarCollapsed,
    handleLeftDrawerResizeStart,
  };
}
