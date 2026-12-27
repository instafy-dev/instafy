import { accountSwitchingAvailable, currentAccountSlot, DEFAULT_SLOT, storedAccount } from "../auth/accountSlots";

export const WORKSPACE_SCOPE_KEY = "instafy.workspace.scope";

function originalOwner(): string | null {
  if (!accountSwitchingAvailable || currentAccountSlot !== DEFAULT_SLOT) return null;
  try {
    return window.localStorage.getItem(WORKSPACE_SCOPE_KEY);
  } catch {
    return null;
  }
}

// Keep pre-switcher keys only for their original login, when its workspace
// scope confirms ownership. Never copy unowned pointers into a new login.
const legacyOwner = originalOwner();

// The last-space hint is now stored per user by the workspace store.
// A secondary login must neither migrate nor clear the original bare hint.
export function canUseLegacyProjectHint(scope: string): boolean {
  return !accountSwitchingAvailable ||
    (currentAccountSlot === DEFAULT_SLOT && (!legacyOwner || scope === legacyOwner));
}

function keysFor(scope: string | undefined) {
  const legacy = scope && scope !== "anonymous" && scope === legacyOwner;
  const suffix = !accountSwitchingAvailable || legacy ? "" : `:account:${currentAccountSlot}:${scope || "anonymous"}`;
  return {
    scope: accountSwitchingAvailable ? scope || "anonymous" : null,
    pendingSwitch: "instafy.pendingProjectSwitch" + suffix,
    suppressCreate: "instafy.suppressProjectAutoCreate" + suffix,
    tabs: "instafy.workspace.tabs" + suffix,
    reviews: "instafy.workspace.git-review-tabs" + suffix,
    deletedSpaces: "instafy.workspace.tabs.deleted-spaces" + suffix,
  } as const;
}

// The store hydrates before AuthProvider mounts. Start with the login in
// this document's slot, and follow the store through sign-in and sign-out.
export let projectStorage = keysFor(storedAccount(currentAccountSlot)?.userId);

export function setProjectStorageScope(scope: string) {
  projectStorage = keysFor(scope);
}
