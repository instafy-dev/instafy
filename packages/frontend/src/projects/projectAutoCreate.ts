import { projectStorage } from "./projectStorage";

function canUseStorage(): boolean {
  return typeof window !== "undefined" && Boolean(window.localStorage);
}

export function suppressProjectAutoCreate() {
  if (!canUseStorage()) {
    return;
  }
  try {
    window.localStorage.setItem(projectStorage.suppressCreate, "1");
  } catch {
    // ignore storage failures
  }
}

export function clearProjectAutoCreateSuppression() {
  if (!canUseStorage()) {
    return;
  }
  try {
    window.localStorage.removeItem(projectStorage.suppressCreate);
  } catch {
    // ignore storage failures
  }
}

export function isProjectAutoCreateSuppressed(): boolean {
  if (!canUseStorage()) {
    return false;
  }
  try {
    return window.localStorage.getItem(projectStorage.suppressCreate) === "1";
  } catch {
    return false;
  }
}
