import { Capacitor } from "@capacitor/core";
import { hasSameOriginAncestor } from "../lib/frameContext";
import { isUUID } from "../utils/uuid";
import { readStoredSessionUser, supabaseAuthStorageKey } from "./sessionUrlParameters";

export type StudioAccount = { slot: string; userId: string; email: string };

export const DEFAULT_SLOT = "default";
const defaultKey = supabaseAuthStorageKey(import.meta.env.VITE_SUPABASE_URL);
const prefix = `${defaultKey}:account:`;
const selectionKey = `instafy.account.${defaultKey?.slice("sb-".length, -"-auth-token".length)}`;

function isSlot(value: string | null): value is string {
  return value === DEFAULT_SLOT || (isUUID(value) && value === value.trim());
}

// The default client keeps auth-js's original key so existing logins and
// self-hosted setups work without migrating any credentials.
export function accountAuthKey(slot: string): string | null {
  if (!defaultKey || !isSlot(slot)) return null;
  return slot === DEFAULT_SLOT ? defaultKey : prefix + slot;
}

function initialSlot(): string | null {
  if (typeof window === "undefined" || !defaultKey) return null;
  try {
    if (Capacitor.isNativePlatform()) return null;
    const saved = window.sessionStorage.getItem(selectionKey) ?? window.localStorage.getItem(selectionKey);
    const slot = isSlot(saved) ? saved : DEFAULT_SLOT;
    if (!hasSameOriginAncestor()) window.sessionStorage.setItem(selectionKey, slot);
    return slot;
  } catch {
    // Without persistent storage keep the original single-account behavior.
    return null;
  }
}

// Fixed for this document. Changing accounts always replaces the document
// so requests, subscriptions and component state cannot cross identities.
const selection = initialSlot();
export const currentAccountSlot = selection ?? DEFAULT_SLOT;
export const accountSwitchingAvailable = selection !== null && !hasSameOriginAncestor();

export function isCurrentAccountSelected(): boolean {
  if (!accountSwitchingAvailable) return true;
  try {
    return window.sessionStorage.getItem(selectionKey) === currentAccountSlot;
  } catch {
    return false;
  }
}

export function rememberCurrentAccount() {
  if (!accountSwitchingAvailable || !isCurrentAccountSelected()) return;
  try {
    window.localStorage.setItem(selectionKey, currentAccountSlot);
  } catch {
    // Still usable in this tab.
  }
}

export function selectAccount(slot: string, page: "studio" | "login", params: URLSearchParams): boolean {
  if (!accountSwitchingAvailable || !isSlot(slot) || !isCurrentAccountSelected()) return false;
  try {
    // Only the query can vary. A return address never supplies the navigation path.
    const path = page === "login" ? "/login" : "/studio";
    window.sessionStorage.setItem(selectionKey, slot);
    window.location.replace(params.size ? `${path}?${params}` : path);
    return true;
  } catch {
    try { window.sessionStorage.setItem(selectionKey, currentAccountSlot); } catch { /* Storage is unavailable. */ }
    return false;
  }
}

export function storedAccount(slot: string): StudioAccount | null {
  if (!accountSwitchingAvailable || !isCurrentAccountSelected()) return null;
  try {
    const user = readStoredSessionUser(window.localStorage, accountAuthKey(slot));
    return user ? { slot, userId: user.id, email: user.email?.trim() ?? "" } : null;
  } catch {
    return null;
  }
}

// Look only for session keys in this Supabase project. PKCE verifiers and
// other auth-js bookkeeping can share the prefix but are never login slots.
export function storedAccounts(): StudioAccount[] {
  if (!accountSwitchingAvailable || !isCurrentAccountSelected()) return [];
  try {
    const slots = new Set([currentAccountSlot, DEFAULT_SLOT]);
    for (const key of Object.keys(window.localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const slot = key.slice(prefix.length);
      if (isUUID(slot) && slot === slot.trim()) slots.add(slot);
    }
    return [...slots].map(storedAccount).filter((entry): entry is StudioAccount => !!entry);
  } catch {
    return [];
  }
}
