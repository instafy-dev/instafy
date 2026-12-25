import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentSession, onSignedInPersonChange, refreshSession } from "../session";

type Listener = (event: string, session: { user: { id: string } } | null) => void;

const client = vi.hoisted(() => ({ supabase: {} as Record<string, unknown> }));
vi.mock("../../lib/supabaseClient", () => client);

const SESSION = { access_token: "token-a", expires_at: 1_800_000_000, user: { id: "person-a" } };

function withAuth(auth: Record<string, unknown>) {
  client.supabase = { auth };
}

/** Subscribes, and returns what reports a sign-in event and what counts the calls. */
function subscribe() {
  let report: Listener = () => {};
  const unsubscribe = vi.fn();
  withAuth({
    onAuthStateChange: (listener: Listener) => {
      report = listener;
      return { data: { subscription: { unsubscribe } } };
    },
  });
  const onChange = vi.fn();
  const stop = onSignedInPersonChange(onChange);
  return { onChange, stop, unsubscribe, report: (...event: Parameters<Listener>) => report(...event) };
}

describe("the session here", () => {
  beforeEach(() => {
    client.supabase = {};
  });

  it("is nobody's when Studio was built without a sign-in", async () => {
    await expect(currentSession()).resolves.toBeNull();
    await expect(refreshSession()).resolves.toBeNull();
    const onChange = vi.fn();
    onSignedInPersonChange(onChange)();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("gives the token, the person and when the token expires", async () => {
    withAuth({ getSession: async () => ({ data: { session: SESSION } }) });
    await expect(currentSession()).resolves.toEqual({
      accessToken: "token-a",
      userId: "person-a",
      expiresAt: 1_800_000_000,
    });
    withAuth({ getSession: async () => ({ data: { session: null } }) });
    await expect(currentSession()).resolves.toBeNull();
  });

  it("renews the token, or says that it could not", async () => {
    withAuth({ refreshSession: async () => ({ data: { session: { ...SESSION, access_token: "token-b" } } }) });
    await expect(refreshSession()).resolves.toMatchObject({ accessToken: "token-b" });
    withAuth({ refreshSession: async () => ({ data: { session: null }, error: new Error("offline") }) });
    await expect(refreshSession()).resolves.toBeNull();
  });
});

describe("a change of the signed-in person", () => {
  it("is not who is signed in at the start, nor a renewed token", () => {
    const { onChange, report } = subscribe();
    report("INITIAL_SESSION", { user: { id: "person-a" } });
    report("TOKEN_REFRESHED", { user: { id: "person-a" } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is a sign-out, and then the next person's sign-in", () => {
    const { onChange, report } = subscribe();
    report("INITIAL_SESSION", { user: { id: "person-a" } });
    report("SIGNED_OUT", null);
    expect(onChange).toHaveBeenCalledTimes(1);
    report("SIGNED_IN", { user: { id: "person-b" } });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("is someone else's sign-in without a sign-out in between", () => {
    const { onChange, report } = subscribe();
    report("INITIAL_SESSION", { user: { id: "person-a" } });
    report("SIGNED_IN", { user: { id: "person-b" } });
    report("TOKEN_REFRESHED", { user: { id: "person-b" } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("is every sign-out, also as the first thing reported and once more", () => {
    const { onChange, report } = subscribe();
    report("SIGNED_OUT", null);
    expect(onChange).toHaveBeenCalledTimes(1);
    report("SIGNED_OUT", null);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("is no longer reported once stopped", () => {
    const { stop, unsubscribe } = subscribe();
    stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
