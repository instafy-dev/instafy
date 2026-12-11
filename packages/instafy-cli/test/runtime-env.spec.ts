import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRuntimeChildEnvironment, buildRuntimeDockerRunArgs, runtimeAgentSessionFile } from "../src/runtime.js";

describe("runtime child environment", () => {
  it("keeps only scoped runtime credentials and removes launcher/user credentials", () => {
    const child = buildRuntimeChildEnvironment({
      PATH: "/bin",
      CONTROLLER_BASE_URL: "https://controller.example",
      RUNTIME_ACCESS_TOKEN: "runtime-machine-token",
      ORIGIN_ACCESS_TOKEN: "origin-token",
      ORIGIN_INTERNAL_TOKEN: "origin-internal-token",
      CONTROLLER_ACCESS_TOKEN: "interactive-controller-token",
      INSTAFY_ACCESS_TOKEN: "interactive-user-token",
      SUPABASE_ACCESS_TOKEN: "supabase-user-token",
      INSTAFY_SERVICE_TOKEN: "service-token",
      RUNTIME_TOKEN: "legacy-runtime-token",
      ORIGIN_TOKEN: "legacy-origin-token",
      WORKSPACE_ACCESS_TOKEN: "workspace-token",
      CONTROLLER_INTERNAL_TOKEN: "controller-internal-token",
      CONTROLLER_TOKEN: "legacy-service-token",
      CONTROLLER_BEARER: "legacy-controller-bearer",
      CONTROLLER_SERVICE_ROLE_KEY: "controller-service-role",
      SUPABASE_SERVICE_ROLE_KEY: "service-role",
      SUPABASE_SERVICE_KEY: "service-key",
      SERVICE_ROLE_KEY: "generic-service-role",
      PROXY_SIGNING_SECRET: "proxy-signing-secret",
      CREDENTIAL_ENCRYPTION_KEY: "credential-key",
      CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS: "previous-credential-keys",
      RUNTIME_SIGNING_PRIVATE_KEY: "runtime-signing-key",
      PROVIDER_AUTH_TOKEN: "provider-token",
      GIT_EDGE_CONTROLLER_TOKEN: "git-controller-token",
      TUNNEL_BROKER_TOKEN: "tunnel-token",
      SUPABASE_REFRESH_TOKEN: "refresh-a",
      INSTAFY_REFRESH_TOKEN: "refresh-b",
      CONTROLLER_REFRESH_TOKEN: "refresh-c",
      REFRESH_TOKEN: "refresh-d",
    });

    expect(child).toMatchObject({
      PATH: "/bin",
      CONTROLLER_BASE_URL: "https://controller.example",
      RUNTIME_ACCESS_TOKEN: "runtime-machine-token",
      ORIGIN_ACCESS_TOKEN: "origin-token",
      ORIGIN_INTERNAL_TOKEN: "origin-internal-token",
    });
    for (const key of [
      "CONTROLLER_ACCESS_TOKEN",
      "INSTAFY_ACCESS_TOKEN",
      "SUPABASE_ACCESS_TOKEN",
      "INSTAFY_SERVICE_TOKEN",
      "RUNTIME_TOKEN",
      "ORIGIN_TOKEN",
      "WORKSPACE_ACCESS_TOKEN",
      "CONTROLLER_INTERNAL_TOKEN",
      "CONTROLLER_TOKEN",
      "CONTROLLER_BEARER",
      "CONTROLLER_SERVICE_ROLE_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_SERVICE_KEY",
      "SERVICE_ROLE_KEY",
      "PROXY_SIGNING_SECRET",
      "CREDENTIAL_ENCRYPTION_KEY",
      "CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS",
      "RUNTIME_SIGNING_PRIVATE_KEY",
      "PROVIDER_AUTH_TOKEN",
      "GIT_EDGE_CONTROLLER_TOKEN",
      "TUNNEL_BROKER_TOKEN",
      "SUPABASE_REFRESH_TOKEN",
      "INSTAFY_REFRESH_TOKEN",
      "CONTROLLER_REFRESH_TOKEN",
      "REFRESH_TOKEN",
    ]) {
      expect(child).not.toHaveProperty(key);
    }
  });

  it("drops the repository, index and object store an inherited git variable names", () => {
    // What a commit hook in a linked worktree hands the commands it starts, the other variables that
    // name another repository, and the `-c` settings git itself keeps for one.
    const linked = "/elsewhere/.git/worktrees/linked";
    const child = buildRuntimeChildEnvironment({
      PATH: "/bin",
      GIT_DIR: linked,
      GIT_WORK_TREE: "/elsewhere/linked",
      GIT_IMPLICIT_WORK_TREE: "0",
      GIT_COMMON_DIR: "/elsewhere/.git",
      GIT_INDEX_FILE: `${linked}/index.lock`,
      GIT_OBJECT_DIRECTORY: "/elsewhere/.git/objects",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/elsewhere/.git/objects",
      GIT_CONFIG: "/elsewhere/.git/config",
      GIT_GRAFT_FILE: "/elsewhere/.git/info/grafts",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_REPLACE_REF_BASE: "refs/replace/",
      GIT_SHALLOW_FILE: "/elsewhere/.git/shallow",
      GIT_PREFIX: "sub/",
      GIT_NAMESPACE: "other",
      GIT_QUARANTINE_PATH: "/elsewhere/.git/objects/tmp_objdir-incoming-1",
      GIT_INTERNAL_SUPER_PREFIX: "sub/",
      GIT_CONFIG_PARAMETERS: "'core.quotepath'='false'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.quotepath",
      GIT_CONFIG_VALUE_0: "false",
      GIT_TERMINAL_PROMPT: "0",
    });

    expect(child).toEqual({
      PATH: "/bin",
      GIT_CONFIG_PARAMETERS: "'core.quotepath'='false'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.quotepath",
      GIT_CONFIG_VALUE_0: "false",
      GIT_TERMINAL_PROMPT: "0",
    });
  });
});

describe("runtime docker launch", () => {
  it("drops process inspection and raw socket capabilities before the image", () => {
    const args = buildRuntimeDockerRunArgs({
      containerName: "instafy-runtime-test",
      hostBindHost: "127.0.0.1",
      hostPort: "54332",
      workspace: "/tmp/instafy-workspace",
      envArgs: ["-e", "WORKSPACE_DIR=/workspace"],
      image: "instafy-runtime-agent:test",
    });

    const imageIndex = args.indexOf("instafy-runtime-agent:test");
    expect(imageIndex).toBe(args.length - 1);
    for (const capability of ["SYS_PTRACE", "NET_RAW"]) {
      const index = args.findIndex(
        (arg, position) => arg === "--cap-drop" && args[position + 1] === capability,
      );
      expect(index, `missing --cap-drop ${capability}`).toBeGreaterThan(-1);
      expect(index).toBeLessThan(imageIndex);
    }
    expect(args.slice(0, 4)).toEqual(["run", "--detach", "--name", "instafy-runtime-test"]);
    expect(args).toContain("WORKSPACE_DIR=/workspace");
  });

  it("runs the agent under an init that reaps what its tools leave behind", () => {
    const args = buildRuntimeDockerRunArgs({
      containerName: "instafy-runtime-test",
      hostBindHost: "127.0.0.1",
      hostPort: "54332",
      workspace: "/tmp/instafy-workspace",
      envArgs: [],
      image: "instafy-runtime-agent:test",
    });
    expect(args.indexOf("--init")).toBeGreaterThan(-1);
    expect(args.indexOf("--init")).toBeLessThan(args.indexOf("instafy-runtime-agent:test"));
  });
});

describe("the saved session a runtime agent re-reads", () => {
  const controller = "https://controller.example";
  const workFile = path.join(os.homedir(), ".instafy", "profiles", "work.json");
  const fromSaved = { tokenSource: "config", runtimeTokenGiven: false } as const;

  it("is the selected profile's file when the runtime started from it, on the same controller", () => {
    const file = runtimeAgentSessionFile({
      env: { CONTROLLER_BASE_URL: `${controller}/` },
      profile: "work",
      savedControllerUrl: controller,
      ...fromSaved,
    });
    expect(file).toBe(workFile);
    // The process runner's environment keeps it.
    expect(buildRuntimeChildEnvironment({ INSTAFY_CLI_CONFIG: file! }).INSTAFY_CLI_CONFIG).toBe(file);
  });

  it("is the agent's default without a profile, on the same controller", () => {
    expect(
      runtimeAgentSessionFile({ env: { CONTROLLER_BASE_URL: controller }, profile: null, savedControllerUrl: controller, ...fromSaved }),
    ).toBeNull();
  });

  it("is an empty file when no session is saved for the agent's controller, with or without a profile", () => {
    // The agent sends what it re-reads to its controller, so another controller's session, or the
    // default one when a profile's is not saved there, must not be re-read.
    for (const profile of ["work", null]) {
      expect(
        runtimeAgentSessionFile({ env: { CONTROLLER_BASE_URL: "https://other.example" }, profile, savedControllerUrl: controller, ...fromSaved }),
      ).toBe(os.devNull);
      expect(
        runtimeAgentSessionFile({ env: { CONTROLLER_BASE_URL: controller }, profile, savedControllerUrl: null, ...fromSaved }),
      ).toBe(os.devNull);
    }
  });

  it("is an empty file when the runtime was started with a token that is not the saved session's", () => {
    // A runtime started as one account must not carry on as the account whose session is saved.
    for (const tokenSource of ["explicit", "env", "none"] as const) {
      for (const profile of ["work", null]) {
        expect(
          runtimeAgentSessionFile({ env: { CONTROLLER_BASE_URL: controller }, profile, savedControllerUrl: controller, tokenSource, runtimeTokenGiven: false }),
          `${tokenSource} ${profile}`,
        ).toBe(os.devNull);
      }
    }
  });

  it("is an empty file when the runtime was given its own runtime token, though a session is saved", () => {
    // --runtime-token and RUNTIME_ACCESS_TOKEN can be another account's: the command mints nothing
    // from the saved session then, so the agent must not fall back to that session either.
    for (const profile of ["work", null]) {
      expect(
        runtimeAgentSessionFile({
          env: { CONTROLLER_BASE_URL: controller },
          profile,
          savedControllerUrl: controller,
          tokenSource: "config",
          runtimeTokenGiven: true,
        }),
        `${profile}`,
      ).toBe(os.devNull);
    }
  });

  it("is left to the person when they set INSTAFY_CLI_CONFIG", () => {
    expect(
      runtimeAgentSessionFile({
        env: { INSTAFY_CLI_CONFIG: "/elsewhere/config.json", CONTROLLER_BASE_URL: "https://other.example" },
        profile: "work",
        savedControllerUrl: controller,
        tokenSource: "explicit",
        runtimeTokenGiven: true,
      }),
    ).toBeNull();
    expect(
      runtimeAgentSessionFile({ env: { INSTAFY_CLI_CONFIG: "  ", CONTROLLER_BASE_URL: controller }, profile: "work", savedControllerUrl: controller, ...fromSaved }),
    ).toBe(workFile);
  });
});

describe("the record of a running runtime agent", () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let home = "";
  let record = "";
  let signals: unknown[][] = [];
  let printed: string[] = [];

  // A signal sent to -1 goes to every process of the person running these tests, so from here on
  // process.kill only records what it is asked. It is never put back, not even after a test: a stop
  // that outlived its test would be given the real one. Each test file has a process of its own.
  const kill = process.kill.bind(process);
  const isRunning = (pid: number) => kill(pid, 0);
  beforeAll(() => {
    process.kill = ((pid: number, signal?: string | number) => {
      signals.push([pid, signal]);
      // As the real one answers: there are processes to signal, and this is none of them.
      if (pid !== null && Number(pid) <= 0) return true;
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    }) as typeof process.kill;
  });

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instafy-runtime-record-")));
    record = path.join(home, ".instafy", "cli-runtime-state.json");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // The CLI keeps the record in the home folder, which it reads as it loads.
    expect(os.homedir()).toBe(home);
    vi.resetModules();
    // Signal 0 reaches nobody, so this is safe even if the stand-in were not there.
    process.kill(-1, 0);
    expect(signals.pop()).toEqual([-1, 0]);
    signals = [];
    printed = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    vi.doUnmock("node:url");
    vi.restoreAllMocks();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    vi.resetModules();
  });

  function writeRecord(pid: unknown) {
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(
      record,
      JSON.stringify({ runner: "process", pid, projectId: randomUUID(), workspace: home, startedAt: new Date().toISOString() }),
    );
  }

  it.each([-1, 0, "-1", 1.5, null])("with pid %j is not a running one, and a stop clears it and signals nothing", async (pid) => {
    const { runtimeStatus, runtimeStop } = await import("../src/runtime.js");
    writeRecord(pid);

    await runtimeStatus({ json: true });
    expect(JSON.parse(printed.pop() ?? "null")).toMatchObject({ running: false });
    expect(fs.existsSync(record)).toBe(true);

    await runtimeStop({ json: true });
    expect(JSON.parse(printed.pop() ?? "null")).toEqual({ stopped: false, reason: "not_running" });
    expect(fs.existsSync(record)).toBe(false);
    expect(signals).toEqual([]);
  }, 20_000);

  it.each([-1, 0])("with pid %j does not keep the next one from starting", async (pid) => {
    const { runtimeStart } = await import("../src/runtime.js");
    writeRecord(pid);
    // Past the record, a start without a sign-in ends here.
    await expect(runtimeStart({ project: randomUUID() })).rejects.toThrow(/Login required/u);
    expect(signals).toEqual([]);
  });

  it("is only written for an agent that started, and goes when it exits", async () => {
    // The CLI looks for the agent in the repository it is in, which is this test's folder here.
    vi.doMock("node:url", async (original) => ({
      ...(await original<typeof import("node:url")>()),
      fileURLToPath: () => path.join(home, "packages", "instafy-cli", "src", "runtime.ts"),
    }));
    const { runtimeStart } = await import("../src/runtime.js");
    const workspace = path.join(home, "workspace");
    const start = () =>
      runtimeStart({
        project: randomUUID(),
        runtimeToken: "a-runtime-token",
        runtimeId: randomUUID(),
        originEndpoint: "http://127.0.0.1:9",
        workspace,
        runtimeMode: "process",
      });

    // A file that may not be run.
    const agent = path.join(home, "target", "debug", "runtime-agent");
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    fs.writeFileSync(agent, '#!/bin/sh\nwhile [ -e "$WORKSPACE_DIR/stay" ]; do sleep 0.1; done\n', { mode: 0o644 });
    await expect(start()).rejects.toThrow(/^runtime-agent did not start: spawn .*runtime-agent EACCES$/u);
    expect(fs.existsSync(record)).toBe(false);

    fs.chmodSync(agent, 0o755);
    fs.writeFileSync(path.join(workspace, "stay"), "");
    await start();
    const { pid } = JSON.parse(fs.readFileSync(record, "utf8")) as { pid: number };
    expect(isRunning(pid)).toBe(true);
    fs.rmSync(path.join(workspace, "stay"));
    await vi.waitFor(() => expect(fs.existsSync(record)).toBe(false), { timeout: 10_000 });
  });
});
