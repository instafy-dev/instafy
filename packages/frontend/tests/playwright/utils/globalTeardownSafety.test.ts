import { afterEach, describe, expect, it, vi } from "vitest";
import { stopHostedRuntimes } from "../global-teardown.js";
import {
  isStackOnThisComputer,
  maySignUpUsersAt,
  runGenericTunnelGrantCleanup,
  shouldSkipGenericTunnelGrantCleanup,
} from "./globalTeardownSafety.js";

describe("generic tunnel-grant teardown safety", () => {
  it("does not invoke shared-log cleanup for an explicit external target", async () => {
    const cleanup = vi.fn(async () => undefined);

    const attempted = await runGenericTunnelGrantCleanup(
      {
        PLAYWRIGHT_EXTERNAL_BASE_URL: "https://prod.instafy.dev",
        VITE_SUPABASE_URL: "https://example.supabase.co",
      },
      cleanup,
    );

    expect(attempted).toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("recognizes a production-style fallback URL even without the external flag", () => {
    expect(
      shouldSkipGenericTunnelGrantCleanup({
        PLAYWRIGHT_ELECTRON_SHARED_BROWSER_BASE_URL: "https://prod.instafy.dev",
      }),
    ).toBe(true);
    expect(
      shouldSkipGenericTunnelGrantCleanup({
        VITE_SUPABASE_URL: "https://example.supabase.co",
      }),
    ).toBe(true);
  });

  it("keeps the existing local cleanup path", async () => {
    const cleanup = vi.fn(async () => undefined);

    const attempted = await runGenericTunnelGrantCleanup(
      {
        PLAYWRIGHT_BASE_URL: "http://127.0.0.1:5173",
        VITE_SUPABASE_URL: "http://localhost:54321",
      },
      cleanup,
    );

    expect(attempted).toBe(true);
    expect(cleanup).toHaveBeenCalledOnce();
  });
});

describe("the stack the setup and teardown may change", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("is on this computer only when its Supabase and its controller both are", () => {
    expect(isStackOnThisComputer("http://127.0.0.1:54321", "http://127.0.0.1:8788")).toBe(true);
    expect(isStackOnThisComputer("http://localhost:54321", "http://[::1]:8788")).toBe(true);
    expect(isStackOnThisComputer("https://example.supabase.co", "http://127.0.0.1:8788")).toBe(false);
    expect(isStackOnThisComputer("http://127.0.0.1:54321", "https://controller.example.com")).toBe(false);
    expect(isStackOnThisComputer("http://127.0.0.1.example.com:54321", "http://127.0.0.1:8788")).toBe(false);
    expect(isStackOnThisComputer("", "http://127.0.0.1:8788")).toBe(false);
  });

  it("signs the suite's users up on another Supabase only when PLAYWRIGHT_ALLOW_HOSTED_SUPABASE=1 asks for it", () => {
    expect(maySignUpUsersAt("http://127.0.0.1:54321", {})).toBe(true);
    expect(maySignUpUsersAt("https://example.supabase.co", {})).toBe(false);
    expect(maySignUpUsersAt("https://example.supabase.co", { PLAYWRIGHT_ALLOW_HOSTED_SUPABASE: "0" })).toBe(false);
    expect(maySignUpUsersAt("https://example.supabase.co", { PLAYWRIGHT_ALLOW_HOSTED_SUPABASE: " 1 " })).toBe(true);
  });

  it("stops the suite's hosted runtimes only through a stack on this computer", async () => {
    const project = "1a0b2c12-f6dd-4a28-84b3-28bce3048bad";
    const request = vi.fn(async () => new Response("", { status: 404 }));
    vi.stubGlobal("fetch", request);
    vi.stubEnv("PLAYWRIGHT_PROJECT_ID", project);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "made-up-service-role");
    for (const [supabase, controller] of [
      ["https://example.supabase.co", "http://127.0.0.1:8788"],
      ["http://127.0.0.1:54321", "https://controller.example.com"],
    ]) {
      vi.stubEnv("VITE_SUPABASE_URL", supabase);
      vi.stubEnv("PLAYWRIGHT_CONTROLLER_URL", controller);
      await stopHostedRuntimes([project]);
    }
    expect(request).not.toHaveBeenCalled();

    vi.stubEnv("VITE_SUPABASE_URL", "http://127.0.0.1:54321");
    vi.stubEnv("PLAYWRIGHT_CONTROLLER_URL", "http://127.0.0.1:8788");
    await stopHostedRuntimes([project]);
    expect(request).toHaveBeenCalledWith(
      `http://127.0.0.1:8788/projects/${project}/runtime/status`,
      expect.anything(),
    );
  });
});
