// src/mobile/ota/state.ts keeps its own copies of these two helpers on purpose. That folder is the mobile
// updater, and a web-only OTA bundle must carry the same updater source as the native build it is sent to
// (docs/Capacitor.md, "OTA packaging boundary"). Importing from here would change that folder and hold back
// mobile web updates until the next native build.

/** The trimmed value stored under `key`, or null when it is empty, missing or storage cannot be read. */
export function readStorageValue(key: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const value = window.localStorage.getItem(key)?.trim() ?? "";
    return value || null;
  } catch {
    return null;
  }
}

/** Stores the trimmed value under `key`, or removes the key when the value is empty or null. */
export function writeStorageValue(key: string, value: string | null) {
  if (typeof window === "undefined") {
    return;
  }
  try {
    if (value && value.trim()) {
      window.localStorage.setItem(key, value.trim());
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // ignore storage failures
  }
}
