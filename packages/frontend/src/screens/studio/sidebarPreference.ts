const SIDEBAR_COLLAPSED_STORAGE_NAME = "instafy.sidebar.collapsed.v1";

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
