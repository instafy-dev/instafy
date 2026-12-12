import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The config needs only defineConfig from Playwright.
vi.mock("@playwright/test", () => ({ defineConfig: (config: unknown) => config }));

const PROJECT = "1a0b2c12-f6dd-4a28-84b3-28bce3048bad";
const HOSTED_SUPABASE = "https://example.supabase.co";
const LOCAL_SUPABASE = "http://127.0.0.1:54321";
const HOSTED_CONTROLLER = "https://controller.example.com";
const LOCAL_CONTROLLER = "http://127.0.0.1:8788";
const REFUSAL = "names a Supabase that is not known to be on this computer";

/**
 * The setup and the config read their addresses when they load, so each case loads them again.
 * They run in a PATH of stand-ins only: psql answers that every project is the suite's own, and
 * docker fails. No private env file of this computer is read, and every request is kept.
 */
describe("what a Playwright run may sign up and change", () => {
  const savedEnv = { ...process.env };
  const request = vi.fn(async () => new Response(null, { status: 204 }));
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-playwright-run-"));
    const bin = path.join(dir, "bin");
    const envDir = path.join(dir, "env");
    fs.mkdirSync(bin);
    fs.mkdirSync(envDir, { mode: 0o700 });
    fs.writeFileSync(path.join(bin, "psql"), `#!/bin/sh\necho ${PROJECT}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    request.mockClear();
    vi.stubGlobal("fetch", request);
    for (const [key, value] of Object.entries({
      PATH: bin,
      PSQL_BIN: path.join(bin, "psql"),
      DOCKER_BIN: path.join(bin, "docker"),
      INSTAFY_ENV_DIR: envDir,
      WORKSPACE_ROOT: path.join(dir, "workspace"),
      TEST_DATABASE_URL: "",
      PLAYWRIGHT_EXTERNAL_BASE_URL: "",
      PLAYWRIGHT_EXTERNAL_STACK: "",
      PLAYWRIGHT_ALLOW_HOSTED_SUPABASE: "",
      PLAYWRIGHT_SUPABASE_URL: "",
      PLAYWRIGHT_CLEANUP_RUNTIME: "0",
      VITE_SUPABASE_ANON_KEY: "made-up-anon",
      SUPABASE_SERVICE_ROLE_KEY: "made-up-service-role",
      DEV_PROVIDER_AUTH_TOKEN: "",
      RUNTIME_PROVIDER_AUTH_TOKEN: "",
    })) {
      vi.stubEnv(key, value);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    // Both modules also write defaults of their own into process.env.
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function stubAddresses(supabaseUrl: string, controllerUrl: string) {
    vi.stubEnv("VITE_SUPABASE_URL", supabaseUrl);
    // The config copies the address into SUPABASE_URL when that one is blank.
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("PLAYWRIGHT_CONTROLLER_URL", controllerUrl);
    vi.resetModules();
  }

  /**
   * What loading the config throws, or null when it loads. A loaded config holds the whole
   * environment, so a failing check never prints it.
   */
  function configRefusal(supabaseUrl: string): Promise<string | null> {
    stubAddresses(supabaseUrl, LOCAL_CONTROLLER);
    return import("../../../playwright.config.js").then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  }

  function loadSetup(supabaseUrl: string, controllerUrl: string) {
    stubAddresses(supabaseUrl, controllerUrl);
    return import("../global-setup.js");
  }

  it("refuses another Supabase in every run, also one that skips the setup with --no-deps", async () => {
    expect(await configRefusal(HOSTED_SUPABASE)).toEqual(expect.stringContaining(REFUSAL));
    // Some specs read PLAYWRIGHT_SUPABASE_URL first, others VITE_SUPABASE_URL.
    vi.stubEnv("PLAYWRIGHT_SUPABASE_URL", HOSTED_SUPABASE);
    expect(await configRefusal(LOCAL_SUPABASE)).toEqual(expect.stringContaining(REFUSAL));
    vi.stubEnv("PLAYWRIGHT_SUPABASE_URL", LOCAL_SUPABASE);
    expect(await configRefusal(HOSTED_SUPABASE)).toEqual(expect.stringContaining(REFUSAL));
  });

  it("loads for the local stack", async () => {
    expect(await configRefusal(LOCAL_SUPABASE)).toBeNull();
  });

  it.each([
    ["PLAYWRIGHT_ALLOW_HOSTED_SUPABASE", "1"],
    ["PLAYWRIGHT_EXTERNAL_STACK", "1"],
    ["PLAYWRIGHT_EXTERNAL_BASE_URL", "https://studio.example.com"],
  ])("loads for another Supabase when %s=%s asks for it", async (key, value) => {
    vi.stubEnv(key, value);
    expect(await configRefusal(HOSTED_SUPABASE)).toBeNull();
  });

  it("stops the setup on another Supabase before it signs anyone up there", async () => {
    const { default: globalSetup } = await loadSetup(HOSTED_SUPABASE, LOCAL_CONTROLLER);
    await expect(globalSetup()).rejects.toThrow(REFUSAL);
    expect(request).not.toHaveBeenCalled();
  });

  it("resets a project and the controller's providers only through a stack on this computer", async () => {
    for (const [supabaseUrl, controllerUrl] of [
      [HOSTED_SUPABASE, LOCAL_CONTROLLER],
      [LOCAL_SUPABASE, HOSTED_CONTROLLER],
    ]) {
      const setup = await loadSetup(supabaseUrl, controllerUrl);
      await setup.purgeControllerQueues({}, PROJECT);
      await setup.ensureControllerProviders("made-up-service-role");
    }
    expect(request).not.toHaveBeenCalled();

    const setup = await loadSetup(LOCAL_SUPABASE, LOCAL_CONTROLLER);
    await setup.purgeControllerQueues({}, PROJECT);
    await setup.ensureControllerProviders("made-up-service-role");
    expect(request).toHaveBeenCalledWith(
      `${LOCAL_SUPABASE}/rest/v1/conversation_messages?project_id=eq.${PROJECT}`,
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(request).toHaveBeenCalledWith(`${LOCAL_CONTROLLER}/providers`, expect.objectContaining({ method: "POST" }));
  });
});
