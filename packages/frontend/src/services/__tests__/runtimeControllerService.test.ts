import { beforeEach, describe, expect, it, vi } from "vitest";

const getSessionMock = vi.hoisted(() => vi.fn());
const refreshSessionMock = vi.hoisted(() => vi.fn());

vi.mock("../../lib/supabaseClient", () => ({
  supabase: {
    auth: {
      getSession: getSessionMock,
      refreshSession: refreshSessionMock
    }
  }
}));

import { resolveControllerAccessToken } from "../runtimeControllerService";

describe("resolveControllerAccessToken", () => {
  beforeEach(() => {
    getSessionMock.mockReset();
    refreshSessionMock.mockReset();
    vi.unstubAllEnvs();
  });

  function signedInFor(seconds: number) {
    getSessionMock.mockResolvedValue({
      data: {
        session: { access_token: "session-token", expires_at: Date.now() / 1000 + seconds }
      }
    });
  }

  it("renews a session token that is about to expire", async () => {
    signedInFor(10);
    refreshSessionMock.mockResolvedValue({ data: { session: { access_token: "renewed-token" } } });
    await expect(resolveControllerAccessToken(null)).resolves.toBe("renewed-token");
  });

  it("keeps the session token it has when it cannot be renewed", async () => {
    signedInFor(10);
    refreshSessionMock.mockResolvedValue({ data: { session: null }, error: new Error("refused") });
    await expect(resolveControllerAccessToken(null)).resolves.toBe("session-token");
    refreshSessionMock.mockRejectedValue(new Error("offline"));
    await expect(resolveControllerAccessToken(null)).resolves.toBe("session-token");
    expect(refreshSessionMock).toHaveBeenCalledTimes(2);
  });

  it("leaves a session token alone that is still good for a while", async () => {
    signedInFor(120);
    await expect(resolveControllerAccessToken(null)).resolves.toBe("session-token");
    expect(refreshSessionMock).not.toHaveBeenCalled();
  });

  it("returns the provided token when present", async () => {
    const result = await resolveControllerAccessToken("explicit-token");
    expect(result).toBe("explicit-token");
    expect(getSessionMock).not.toHaveBeenCalled();
  });

  it("returns the Supabase session token when available", async () => {
    getSessionMock.mockResolvedValue({
      data: {
        session: { access_token: "session-token" }
      }
    });

    const result = await resolveControllerAccessToken(null);
    expect(result).toBe("session-token");
    expect(getSessionMock).toHaveBeenCalledTimes(1);
  });

  it("returns null when session is missing", async () => {
    getSessionMock.mockResolvedValue({
      data: {
        session: null
      }
    });

    const result = await resolveControllerAccessToken(null);
    expect(result).toBeNull();
    expect(getSessionMock).toHaveBeenCalledTimes(1);
  });

  it("returns null when no token sources are available", async () => {
    getSessionMock.mockResolvedValue({
      data: {
        session: null
      }
    });
    const result = await resolveControllerAccessToken(null);
    expect(result).toBeNull();
    expect(getSessionMock).toHaveBeenCalledTimes(1);
  });
});
