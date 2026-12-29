import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tryRuntimeUpdate } from "../src/runtime-auto-update.js";
import { currentRuntimeRevision } from "../src/runtime-update-source.js";

const controllerUrl = "https://controller.invalid";
const account = {
  controllerUrl, runtimeId: randomUUID(), projectId: randomUUID(),
  controllerAccessToken: "test-owner", tokenSource: "explicit" as const, profile: null, cwd: "",
};
const base = `${controllerUrl}/projects/${account.projectId}/runtime/${account.runtimeId}`;
let home: string;
const source = { runner: "process" as const, bin: "" };
const replace = vi.fn(async (_next: string) => {});
let enabled = true;
const check = () => tryRuntimeUpdate({ source, account, revision: "earlier", replace, enabled: () => enabled });

function mockActivity(status = {}, onDrain?: () => void) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-owner");
    calls.push(url);
    const drain = url.endsWith("/drain-if-idle");
    if (drain) onDrain?.();
    return Response.json({
      ok: true, runtimeId: account.runtimeId, contractVersion: 1, activeJobCount: 0,
      status: drain ? "draining" : "ready",
      drainExpiresAt: drain ? new Date(Date.now() + 90_000).toISOString() : null,
      ...(drain ? status : {}),
    });
  });
  return calls;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-runtime-update-test-"));
  source.bin = path.join(home, "runtime-agent");
  fs.writeFileSync(source.bin, "second", { mode: 0o755 });
  enabled = true;
  replace.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("node:url");
  fs.rmSync(home, { recursive: true, force: true });
});

describe("idle runtime updates", () => {
  it("preserves the controller path prefix and removes trailing slashes for drain and resume", async () => {
    const calls = mockActivity({ activeJobCount: 1 });
    const prefixed = { ...account, controllerUrl: controllerUrl + "/api///" };
    const prefix = `${controllerUrl}/api/projects/${account.projectId}/runtime/${account.runtimeId}`;
    expect(await tryRuntimeUpdate({
      source, account: prefixed, revision: "earlier", replace, enabled: () => true,
    })).toBe("deferred");
    expect(calls).toEqual([prefix + "/drain-if-idle", prefix + "/resume"]);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([409, 404])("leaves a busy runtime or older controller alone (HTTP %i)", async status => {
    const fetch = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal("fetch", fetch);
    if (status === 409) expect(await check()).toBe("deferred");
    else await expect(check()).rejects.toThrow("could not confirm");
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(base + "/drain-if-idle", expect.anything());
    expect(replace).not.toHaveBeenCalled();
  });

  it("makes no controller requests for unchanged binaries or disabled updates", async () => {
    const calls = mockActivity();
    const revision = await currentRuntimeRevision(source);
    expect(await tryRuntimeUpdate({ source, account, revision, enabled: () => true, replace })).toBe("current");
    enabled = false;
    expect(await check()).toBe("deferred");
    expect(calls).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    { activeJobCount: 1 }, { activeJobCount: null }, { activeJobCount: "0" },
    { drainExpiresAt: "invalid" }, { drainExpiresAt: new Date().toISOString() },
  ])("resumes and defers on unavailable or busy activity (%j)", async (status) => {
    const calls = mockActivity(status);
    expect(await check()).toBe("deferred");
    expect(calls).toEqual([base + "/drain-if-idle", base + "/resume"]);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([{ ok: false }, { runtimeId: randomUUID() }, { contractVersion: 2 }, { status: "running" }])(
    "refuses an unconfirmed drain (%j)", async (status) => {
      mockActivity(status);
      await expect(check()).rejects.toThrow();
      expect(replace).not.toHaveBeenCalled();
    },
  );

  it("rechecks the setting and binary after the drain", async () => {
    for (const change of [() => { enabled = false; }, () => fs.writeFileSync(source.bin, "third")]) {
      enabled = true;
      const calls = mockActivity({}, change);
      expect(await check()).toBe("deferred");
      expect(calls).toEqual([base + "/drain-if-idle", base + "/resume"]);
      expect(replace).not.toHaveBeenCalled();
    }
  });

  it("replaces only the checked revision behind an idle fence", async () => {
    const calls = mockActivity();
    expect(await check()).toBe("replaced");
    expect(replace).toHaveBeenCalledWith(await currentRuntimeRevision(source));
    expect(calls).toEqual([base + "/drain-if-idle"]);
  });
});

it.skipIf(process.platform === "win32")("restarts a foreground process with its original workspace and identity", async () => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.resetModules();
  vi.doMock("node:url", async (original) => ({
    ...(await original<typeof import("node:url")>()),
    fileURLToPath: () => path.join(home, "packages", "instafy-cli", "src", "runtime.ts"),
  }));
  const { runtimeAutoUpdate } = await import("../src/runtime-auto-update.js");
  const { runtimeStart, runtimeStop } = await import("../src/runtime.js");
  const bin = path.join(home, "target", "debug", "runtime-agent");
  const workspace = path.join(home, "workspace");
  const events = path.join(workspace, "events");
  const publish = (name: string) => {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin + ".tmp", `#!${process.execPath}
      const { RUNTIME_ID, WORKSPACE_DIR, RUNTIME_ACCESS_TOKEN } = process.env;
      process.on('SIGINT', () => process.exit(0));
      require("node:fs").appendFileSync(WORKSPACE_DIR + "/events", [${JSON.stringify(name)}, RUNTIME_ID, RUNTIME_ACCESS_TOKEN.split(".")[2]].join(" ") + "\\n");
      setInterval(() => {}, 5000);`, { mode: 0o755 });
    fs.renameSync(bin + ".tmp", bin);
  };
  publish("a");
  let generation = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === base + "/drain-if-idle") {
      return Response.json({ ok: true, runtimeId: account.runtimeId, contractVersion: 1, activeJobCount: 0,
        status: "draining", drainExpiresAt: new Date(Date.now() + 90_000).toISOString() });
    }
    expect(url).toBe(`${controllerUrl}/projects/${account.projectId}/runtime/token`);
    const claims = Buffer.from(JSON.stringify({ runtime_id: account.runtimeId })).toString("base64url");
    return Response.json({ runtimeId: account.runtimeId, token: `header.${claims}.${++generation}` });
  });
  runtimeAutoUpdate("on");
  await runtimeStart({
    controllerUrl, controllerAccessToken: "test-owner", project: account.projectId, workspace,
    runtimeMode: "process", originEndpoint: "http://127.0.0.1:9",
  });
  try {
    await vi.waitFor(() => expect(fs.existsSync(events)).toBe(true));
    publish("b");
    await vi.waitFor(() => expect(fs.readFileSync(events, "utf8")).toEqual(
      `a ${account.runtimeId} 1\nb ${account.runtimeId} 2\n`,
    ), { timeout: 10_000 });
  } finally {
    await runtimeStop();
  }
}, 30_000);
