import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { accountAuth, supabase } from "../lib/supabaseClient";
import type { AccountChangeGuard } from "../navigation/accountNavigation";
import { buildNotificationClickUrl, canonicalNotificationUrl, parseNotificationClickUrl } from "../notifications/notificationContract";
import { generateUUID } from "../utils/uuid";
import {
  accountSwitchingAvailable,
  currentAccountSlot,
  selectAccount,
  storedAccount,
  storedAccounts,
  type StudioAccount,
} from "./accountSlots";
import { unverifiedJwtClaims } from "./sessionUrlParameters";

export { accountSwitchingAvailable, currentAccountSlot, isCurrentAccountSelected, type StudioAccount } from "./accountSlots";

// Who is signed in to Studio here, and their access token. AuthProvider and the
// sign-in screens start and end sessions. Components read the session with
// useAuth(); other code reads it from this module instead of from Supabase
// (.eslintrc.cjs lists the exceptions), so the way people sign in stays in one
// place. A request to the controller takes its token from
// services/runtimeController/core.ts: when Studio was opened with another
// controller, that one must not get this token.

export interface SignedInSession {
  accessToken: string;
  userId: string | null;
  /** When the access token expires, in seconds since 1970; null when unknown. */
  expiresAt: number | null;
}

// Without Supabase settings, `supabase` is a stand-in that has no `auth`.
function authClient(): SupabaseClient["auth"] | undefined {
  return (supabase as Partial<SupabaseClient>).auth;
}

function signedInSession(session: Session | null | undefined): SignedInSession | null {
  if (!session) {
    return null;
  }
  return {
    accessToken: session.access_token,
    userId: session.user?.id ?? null,
    expiresAt: session.expires_at ?? null,
  };
}

/**
 * The session here. Null when nobody is signed in, and also while a token that
 * has expired, or is about to, cannot be renewed, for example without a network.
 */
export async function currentSession(): Promise<SignedInSession | null> {
  const result = await authClient()?.getSession();
  return signedInSession(result?.data.session);
}

/** Asks for a new access token now. Null when the session could not be renewed. */
export async function refreshSession(): Promise<SignedInSession | null> {
  const result = await authClient()?.refreshSession();
  return signedInSession(result?.data.session);
}

/**
 * Calls `onChange` whenever the person signed in here changes: on every report
 * of a sign-out, and when someone else signs in. Who is signed in when this
 * starts is not a change, and neither is a renewed token. When the session
 * can't be read at the start, for example without a network, its return is one.
 * Returns a function that stops it.
 */
export function onSignedInPersonChange(onChange: () => void): () => void {
  let person: string | null | undefined;
  const listener = authClient()?.onAuthStateChange((event, session) => {
    const next = session?.user?.id ?? null;
    const changed = event === "SIGNED_OUT" || (person !== undefined && next !== person);
    person = next;
    if (changed) {
      onChange();
    }
  });
  return () => listener?.data.subscription.unsubscribe();
}

type AccountIdentity = Pick<StudioAccount, "slot" | "userId">;

/** Synchronous stale-work guard, not authorization. Slots may be reused. */
export function isAccountSignedIn(account: AccountIdentity): boolean {
  return !!account.userId && storedAccount(account.slot)?.userId === account.userId;
}

/** Never fall back to the foreground login if a refresh or owner check fails. */
export async function getAccountSession(account: AccountIdentity): Promise<SignedInSession | null> {
  if (!isAccountSignedIn(account)) return null;
  try {
    const result = await accountAuth(account.slot)?.getSession();
    const session = signedInSession(result?.data.session);
    if (result?.error || !session?.accessToken || session.userId !== account.userId || !isAccountSignedIn(account)) {
      return null;
    }
    const subject = unverifiedJwtClaims(session.accessToken)?.sub;
    return subject && subject !== account.userId ? null : session;
  } catch {
    return null;
  }
}

function distinctAccounts(accounts: StudioAccount[]) {
  // A repeated OAuth sign-in can put the same person in two slots. Prefer
  // the active slot and never show two notifications for the same account.
  return accounts.filter((account, index) => accounts.findIndex(item => item.userId === account.userId) === index);
}

export async function getSignedInAccounts(): Promise<StudioAccount[]> {
  const accounts = storedAccounts();
  const sessions = await Promise.all(accounts.map(getAccountSession));
  return distinctAccounts(accounts.filter((account, index) => sessions[index] && isAccountSignedIn(account)));
}

/** Track local session events and slots added or removed in another tab. */
export function observeSignedInAccounts(onChange: (accounts: StudioAccount[]) => void): () => void {
  if (!accountSwitchingAvailable) return () => {};
  const listeners = new Map<string, () => void>();
  let stopped = false;
  function sync() {
    if (stopped) return;
    const accounts = storedAccounts();
    const slots = new Set([currentAccountSlot, ...accounts.map(account => account.slot)]);
    for (const [slot, unsubscribe] of listeners) {
      if (slots.has(slot)) continue;
      unsubscribe();
      listeners.delete(slot);
    }
    for (const slot of slots) {
      if (listeners.has(slot)) continue;
      const result = accountAuth(slot)?.onAuthStateChange(() => queueMicrotask(sync));
      if (result) listeners.set(slot, () => result.data.subscription.unsubscribe());
    }
    onChange(distinctAccounts(accounts));
  }

  function onStorage(event: StorageEvent) {
    if (!event.key || event.key.startsWith("sb-")) sync();
  }
  sync();
  window.addEventListener("storage", onStorage);
  return () => {
    stopped = true;
    window.removeEventListener("storage", onStorage);
    listeners.forEach(unsubscribe => unsubscribe());
  };
}

export async function switchAccount(
  account: AccountIdentity,
  path = "/studio",
  guard?: AccountChangeGuard,
  options?: { isCurrent: () => boolean; revalidate?: () => Promise<boolean> },
): Promise<boolean> {
  const click = parseNotificationClickUrl(path);
  if (click && click.accountId !== account.userId) return false;
  const target = click ? buildNotificationClickUrl({ ...click, url: click.resourceUrl }) : canonicalNotificationUrl(path);
  if (!target) return false;
  const params = new URLSearchParams(target.split("?")[1]);
  const source = storedAccount(currentAccountSlot)?.userId;
  if (!await getAccountSession(account)) return false;
  const current = () => (options?.isCurrent() ?? true) &&
    isAccountSignedIn(account) && storedAccount(currentAccountSlot)?.userId === source;
  if (!current()) return false;
  const proceed = () => current() && selectAccount(account.slot, "studio", params);
  if (!guard) return proceed();
  return guard(proceed, async () => {
    if (!current() || !await getAccountSession(account) || !current()) return false;
    return (!options?.revalidate || await options.revalidate()) && current();
  }) !== false;
}

export function startAddingAccount(redirect?: string): boolean {
  const params = new URLSearchParams({ mode: "add-account" });
  const path = redirect && canonicalNotificationUrl(redirect);
  if (path) params.set("redirect", path);
  return selectAccount(generateUUID(), "login", params);
}
