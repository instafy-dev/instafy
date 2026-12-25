import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "../lib/supabaseClient";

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
