import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { reservedPreviewPorts } from "../src/local-site.js";
import { listenAvoiding, unusedLoopbackPort } from "./loopback-servers.mjs";
import {
  detectListeningProcess,
  parseServeCommand,
  portIsFree,
  preferredSitePort,
  pageServeCommand,
  pageServerFolder,
  previewClose,
  previewOpen,
  printPreviewOpen,
  resolvePreviewServe,
  parseExplicitServeCommand,
  secretInServeCommand,
  resolveWorkspaceRoot,
  startPreviewSite,
  workspaceRelativeDir,
} from "../src/preview.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A space's workspace at <WORKSPACE_DIR>/<space id> with a `site` folder. */
function workspace() {
  const base = tempDir("instafy-ws-");
  const projectId = randomUUID();
  const root = path.join(base, projectId);
  fs.mkdirSync(path.join(root, "site", "www"), { recursive: true });
  return { base, projectId, root, env: { WORKSPACE_DIR: base } as NodeJS.ProcessEnv };
}

/**
 * A fake /proc: `net/tcp` lists a listening socket on `port` (inode 4242) and an established one; pid 300 holds the
 * listening socket, pid 200 an unrelated one.
 */
function fakeProc(port: number, argv: string[], cwd: string, second?: { port: number; argv: string[] }) {
  const proc = tempDir("instafy-proc-");
  fs.mkdirSync(path.join(proc, "net"));
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  fs.writeFileSync(
    path.join(proc, "net", "tcp"),
    [
      header,
      `   0: 0100007F:${hexPort} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0000000000000000 100 0 0 10 0`,
      `   1: 0100007F:${hexPort} 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 5151 1 0000000000000000 20 4 30 10 -1`,
    ].join("\n"),
  );
  fs.writeFileSync(path.join(proc, "net", "tcp6"), `${header}\n`);
  const addPid = (pid: number, socket: string, args: string[]) => {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(path.join(dir, "fd"), { recursive: true });
    fs.symlinkSync("/dev/null", path.join(dir, "fd", "0"));
    fs.symlinkSync(socket, path.join(dir, "fd", "3"));
    fs.writeFileSync(path.join(dir, "cmdline"), `${args.join("\0")}\0`);
    fs.symlinkSync(cwd, path.join(dir, "cwd"));
  };
  addPid(200, "socket:[5151]", ["node", "other.js"]);
  addPid(300, "socket:[4242]", argv);
  addPid(301, "socket:[4242]", ["worker"]);
  if (second) {
    const hex = second.port.toString(16).toUpperCase().padStart(4, "0");
    fs.appendFileSync(path.join(proc, "net", "tcp"), `\n2: 0100007F:${hex} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 6161\n`);
    addPid(400, "socket:[6161]", second.argv);
  }
  return proc;
}

describe("preview start command", () => {
  it("splits one command like a shell would, without running a shell", () => {
    expect(parseServeCommand("python3 -m http.server 8000")).toEqual(["python3", "-m", "http.server", "8000"]);
    expect(parseServeCommand(`node "my site/server.mjs" start --title 'Site preview' a\\ b`)).toEqual([
      "node",
      "my site/server.mjs",
      "start",
      "--title",
      "Site preview",
      "a b",
    ]);
    expect(parseServeCommand(`echo "say \\"hi\\"" '' x*`)).toEqual(["echo", 'say "hi"', "", "x*"]);
    for (const bad of [
      "",
      "   ",
      "npm run dev | tee log",
      "a && b",
      "a; b",
      "serve > out.log",
      "serve $PORT",
      'serve "$PORT"',
      "serve `id`",
      "serve $(id)",
      "a\nb",
      "'open",
      "trailing\\",
    ]) {
      expect(() => parseServeCommand(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("finds the workspace and keeps directories inside it", () => {
    const ws = workspace();
    expect(resolveWorkspaceRoot(ws.env, ws.projectId)).toBe(ws.root);
    expect(resolveWorkspaceRoot({ WORKSPACE_PROJECT_DIR: path.join(ws.root, "site") }, null)).toBe(
      path.join(ws.root, "site"),
    );
    expect(resolveWorkspaceRoot({}, ws.projectId)).toBeNull();
    expect(resolveWorkspaceRoot(ws.env, randomUUID())).toBeNull();
    expect(workspaceRelativeDir(ws.root, ws.root)).toBe(".");
    expect(workspaceRelativeDir(ws.root, path.join(ws.root, "site", "www"))).toBe("site/www");
    expect(workspaceRelativeDir(ws.root, ws.base)).toBeNull();
    fs.symlinkSync(ws.base, path.join(ws.root, "escape"));
    expect(workspaceRelativeDir(ws.root, path.join(ws.root, "escape"))).toBeNull();
  });

  it("reads the listening process's argv and directory from /proc", () => {
    const ws = workspace();
    const site = path.join(ws.root, "site");
    const proc = fakeProc(8000, ["python3", "-m", "http.server", "8000"], site);
    expect(detectListeningProcess(8000, proc)).toEqual({
      pid: 300,
      argv: ["python3", "-m", "http.server", "8000"],
      cwd: site,
    });
    expect(detectListeningProcess(8001, proc)).toBeNull();
    expect(detectListeningProcess(8000, path.join(proc, "missing"))).toBeNull();

    expect(resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, procRoot: proc })).toEqual({
      serve: { argv: ["python3", "-m", "http.server", "8000"], cwd: "site" },
    });
  });

  it("says why a site is not restartable instead of recording something that would not survive a sleep", () => {
    const ws = workspace();
    const outside = tempDir("instafy-outside-");
    const fromOutside = fakeProc(8000, ["python3", "-m", "http.server"], outside);
    expect(resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, procRoot: fromOutside }).serve).toBeNull();
    const tmpScript = fakeProc(8000, ["node", "/tmp/server.js"], path.join(ws.root, "site"));
    const result = resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, procRoot: tmpScript });
    expect(result.serve).toBeNull();
    expect(result.note).toContain("/tmp/server.js");
    expect(resolvePreviewServe({ port: 8001, projectId: ws.projectId, env: ws.env, procRoot: tmpScript }).note).toContain(
      "--serve-cmd",
    );
    expect(resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: {}, procRoot: tmpScript }).serve).toBeNull();
    const mac = resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, platform: "darwin" });
    expect(mac.serve).toBeNull();
    expect(mac.note).toContain("--serve-cmd");
  });

  it("never records a start command that carries a secret: members could read it", () => {
    const ws = workspace();
    const site = path.join(ws.root, "site");
    for (const argv of [
      ["node", "server.js", "--api-key", "sk-live-aaaaaaaaaaaaaaaa"],
      ["node", "server.js", "--token=abc123"],
      ["env", "OPENAI_API_KEY=sk-x", "node", "server.js"],
      ["node", "server.js", "--db", "postgres://app:hunter2@db.internal:5432/app"],
      ["node", "server.js", ["gh", "p_abcdefghijklmnopqrstuvwxyz0123"].join("")],
      ["python3", "app.py", "--password", "hunter2"],
    ]) {
      const result = resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, procRoot: fakeProc(8000, argv, site) });
      expect(result.serve, argv.join(" ")).toBeNull();
      expect(result.note).toMatch(/looks like a secret .*--serve-cmd/);
      expect(result.note).not.toMatch(/hunter2|sk-live|abc123|gh[p]_/);
    }
    // ordinary commands, and flags that only switch something off, are recorded
    for (const argv of [
      ["node", "server.mjs", "--no-token", "site/"],
      ["python3", "-m", "http.server", "4174", "--directory", "sites/x"],
      ["npx", "vite", "--host", "127.0.0.1", "--port", "5173"],
      ["node", "server.js", "--session-dir", "/data"],
      ["node", "server.js", "--author", "kim"],
    ]) {
      const result = resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, procRoot: fakeProc(8000, argv, site) });
      expect(result.serve, argv.join(" ")).toEqual({ argv, cwd: "site" });
    }
    expect(secretInServeCommand(["node", "server.mjs", "x", "--detach"])).toBeNull();
  });

  it("takes --serve-cmd from a directory inside the workspace", () => {
    const ws = workspace();
    expect(
      resolvePreviewServe({
        port: 8000,
        projectId: ws.projectId,
        env: ws.env,
        serveCmd: "node server.mjs --port 8000",
        cwd: path.join(ws.root, "site", "www"),
        platform: "darwin",
      }),
    ).toEqual({ serve: { argv: ["node", "server.mjs", "--port", "8000"], cwd: "site/www" } });
    expect(() =>
      resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, serveCmd: "serve", cwd: tempDir("x-") }),
    ).toThrow(/inside the space's workspace/);
    expect(() => resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: {}, serveCmd: "serve" })).toThrow(
      /WORKSPACE_DIR/,
    );
  });

  it("refuses a --serve-cmd that carries a secret, as it refuses one read from the process", () => {
    const ws = workspace();
    for (const serveCmd of [
      "node server.js --api-key sk-live-aaaaaaaaaaaaaaaa",
      "node server.js --token x",
      "env API_KEY=hunter2 node server.js",
      "node server.js --db postgres://app:hunter2@db.internal:5432/app",
    ]) {
      let message = "";
      try {
        resolvePreviewServe({ port: 8000, projectId: ws.projectId, env: ws.env, serveCmd, cwd: ws.root, platform: "darwin" });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, serveCmd).toMatch(/looks like a secret .*env file/);
      expect(message).not.toMatch(/hunter2|sk-live/);
      expect(() => parseExplicitServeCommand(serveCmd)).toThrow(/looks like a secret/);
    }
    expect(parseExplicitServeCommand("node server.js --no-token")).toEqual(["node", "server.js", "--no-token"]);
  });
});

describe("instafy preview open records how to start the site", () => {
  async function listen(server: http.Server): Promise<number> {
    // Never on a port `preview open` refuses (exit 3), which the operating system can pick.
    const port = await listenAvoiding(server, reservedPreviewPorts());
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return port;
  }

  function stubRathole(): string {
    const dir = tempDir("instafy-stub-rathole-");
    const file = path.join(dir, "rathole");
    const pids = path.join(dir, "pids");
    fs.writeFileSync(file, `#!/bin/sh\necho $$ >> "${pids}"\nexec sleep 30\n`, { mode: 0o755 });
    cleanups.push(() => {
      for (const pid of (fs.existsSync(pids) ? fs.readFileSync(pids, "utf8") : "").split("\n").filter(Boolean)) {
        try {
          process.kill(Number(pid), "SIGKILL");
        } catch {
          // gone
        }
      }
    });
    return file;
  }

  async function open(params: { serverRecords: boolean }) {
    const ws = workspace();
    const projectId = ws.projectId;
    const bodies: Array<Record<string, unknown>> = [];
    const controller = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.writeHead(req.url?.endsWith("/ready") ? 200 : 201, { "content-type": "application/json" });
        if (req.url === `/projects/${projectId}/previews`) {
          bodies.push(JSON.parse(body) as Record<string, unknown>);
          res.end(
            JSON.stringify({
              previewId: "preview-1",
              status: "active",
              credentials: { server: "127.0.0.1:7000", token: "t", service: "svc_preview-1" },
              ...(params.serverRecords ? { restartable: true } : {}),
            }),
          );
        } else {
          res.end(JSON.stringify({ messageId: "message-1", health: { listening: true, status: 200 } }));
        }
      });
    });
    const controllerPort = await listen(controller);
    const sitePort = await listen(http.createServer((_req, res) => res.end("ok")));
    const home = tempDir("instafy-home-");
    const saved = { HOME: process.env.HOME, WORKSPACE_DIR: process.env.WORKSPACE_DIR };
    process.env.HOME = home;
    process.env.WORKSPACE_DIR = ws.base;
    try {
      const result = await previewOpen({
        project: projectId,
        controllerUrl: `http://127.0.0.1:${controllerPort}`,
        controllerToken: "test-token",
        port: sitePort,
        title: "Site preview",
        ratholeBin: stubRathole(),
        serveCmd: `python3 -m http.server ${sitePort}`,
        cwd: path.join(ws.root, "site"),
      });
      return { result, bodies, sitePort };
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.WORKSPACE_DIR === undefined) delete process.env.WORKSPACE_DIR;
      else process.env.WORKSPACE_DIR = saved.WORKSPACE_DIR;
    }
  }

  it("sends the start command and reports a restartable preview", async () => {
    const { result, bodies, sitePort } = await open({ serverRecords: true });
    expect(bodies[0]!["serve"]).toEqual({ argv: ["python3", "-m", "http.server", String(sitePort)], cwd: "site" });
    expect(result.restartable).toBe(true);
    expect(result.restartNote).toBeUndefined();
  }, 30000);

  it("does not claim restartable when the server did not record it", async () => {
    const { result } = await open({ serverRecords: false });
    expect(result.restartable).toBe(false);
    expect(result.restartNote).toBeTruthy();
  }, 30000);
});

describe("instafy preview open --start", () => {
  async function listenOn(server: http.Server): Promise<number> {
    // Never on a port `preview open` refuses (exit 3), which the operating system can pick.
    const port = await listenAvoiding(server, reservedPreviewPorts());
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return port;
  }

  // Free on both loopback addresses, as the CLI checks, and not one Instafy keeps for itself.
  const freePort = () => unusedLoopbackPort({ avoid: reservedPreviewPorts({}) });

  function stubRathole(): string {
    const dir = tempDir("instafy-stub-rathole-");
    const file = path.join(dir, "rathole");
    const pids = path.join(dir, "pids");
    fs.writeFileSync(file, `#!/bin/sh\necho $$ >> "${pids}"\nexec sleep 30\n`, { mode: 0o755 });
    cleanups.push(() => {
      for (const pid of (fs.existsSync(pids) ? fs.readFileSync(pids, "utf8") : "").split("\n").filter(Boolean)) {
        try {
          process.kill(Number(pid), "SIGKILL");
        } catch {
          // gone
        }
      }
    });
    return file;
  }

  /** Stops a site a test started, by its own process group (it runs in its own session). */
  function stopLater(pid: number | null | undefined) {
    if (!pid) return;
    cleanups.push(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    });
  }

  // A site script: records its environment's names (never values) and process group, then serves `port`.
  const SITE_SCRIPT = [
    'import fs from "node:fs";',
    'import http from "node:http";',
    "const [port, keysFile] = process.argv.slice(2);",
    "fs.writeFileSync(keysFile, JSON.stringify(Object.keys(process.env)));",
    'console.log("site starting");',
    'http.createServer((_req, res) => res.end("hello")).listen(Number(port), "127.0.0.1");',
  ].join("\n");

  const INJECTED_ENV = {
    CONTROLLER_ACCESS_TOKEN: "injected-job-token-for-test",
    SUPABASE_ACCESS_TOKEN: "injected-login-for-test",
    CONTROLLER_BASE_URL: "http://127.0.0.1:1",
    SITE_PLAIN_SETTING: "kept",
  };

  async function openWithStart(params: {
    serveCmd?: (ws: ReturnType<typeof workspace>, sitePort: number) => string;
    sitePort?: number;
    cwd?: (ws: ReturnType<typeof workspace>) => string;
  }) {
    const ws = workspace();
    const projectId = ws.projectId;
    const site = path.join(ws.root, "site");
    fs.writeFileSync(path.join(site, "server.mjs"), SITE_SCRIPT);
    fs.writeFileSync(path.join(site, "exits.mjs"), 'console.log("boom: missing config"); process.exit(3);\n');
    const requests: string[] = [];
    const controller = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(req.url?.endsWith("/ready") ? 200 : 201, { "content-type": "application/json" });
        if (req.url === `/projects/${projectId}/previews`) {
          res.end(
            JSON.stringify({
              previewId: "preview-1",
              status: "active",
              credentials: { server: "127.0.0.1:7000", token: "t", service: "svc_preview-1" },
              restartable: true,
            }),
          );
        } else {
          res.end(JSON.stringify({ messageId: "message-1", health: { listening: true, status: 200 } }));
        }
      });
    });
    const controllerPort = await listenOn(controller);
    const sitePort = params.sitePort ?? (await freePort());
    const keysFile = path.join(ws.root, "env-keys.json");
    const home = tempDir("instafy-home-");
    const saved: Record<string, string | undefined> = { HOME: process.env.HOME, WORKSPACE_DIR: process.env.WORKSPACE_DIR };
    for (const name of Object.keys(INJECTED_ENV)) saved[name] = process.env[name];
    process.env.HOME = home;
    process.env.WORKSPACE_DIR = ws.base;
    Object.assign(process.env, INJECTED_ENV);
    const serveCmd = params.serveCmd
      ? params.serveCmd(ws, sitePort)
      : `'${process.execPath}' server.mjs ${sitePort} '${keysFile}'`;
    try {
      const result = await previewOpen({
        project: projectId,
        controllerUrl: `http://127.0.0.1:${controllerPort}`,
        controllerToken: "test-token",
        port: sitePort,
        title: "Site preview",
        ratholeBin: stubRathole(),
        serveCmd,
        cwd: params.cwd ? params.cwd(ws) : site,
        start: true,
        startTimeoutMs: 15_000,
      });
      stopLater(result.startedPid);
      return { result, ws, keysFile, sitePort, requests };
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  async function failure(promise: Promise<unknown>): Promise<{ message: string; exitCode?: number }> {
    try {
      await promise;
    } catch (error) {
      return { message: (error as Error).message, exitCode: (error as { exitCode?: number }).exitCode };
    }
    throw new Error("expected a failure");
  }

  it("starts the site in its own session without Instafy credentials, waits for it and reports its pid and log", async () => {
    const { result, ws, keysFile, sitePort, requests } = await openWithStart({});
    expect(result.status).toBe("live");
    expect(result.restartable).toBe(true);
    expect(typeof result.startedPid).toBe("number");
    expect(result.logFile).toBe(path.join(ws.root, ".instafy", "agent", "logs", `preview-${sitePort}.log`));
    expect(fs.readFileSync(result.logFile!, "utf8")).toContain("site starting");
    // Key names only: the values are never read or printed.
    const keys = JSON.parse(fs.readFileSync(keysFile, "utf8")) as string[];
    expect(keys).not.toContain("CONTROLLER_ACCESS_TOKEN");
    expect(keys).not.toContain("SUPABASE_ACCESS_TOKEN");
    expect(keys).toContain("CONTROLLER_BASE_URL");
    expect(keys).toContain("SITE_PLAIN_SETTING");
    // Its own session: it leads its own process group, so a terminal's process-group kill does not reach it.
    const pgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(result.startedPid)], { encoding: "utf8" }).trim());
    expect(pgid).toBe(result.startedPid);
    expect(requests.some((line) => line.endsWith("/ready"))).toBe(true);
  }, 30000);

  it("refuses a port where another server answers, and starts nothing there: it is never this site 'already running'", async () => {
    const sitePort = await listenOn(http.createServer((_req, res) => res.end("another site")));
    let root = "";
    const { message, exitCode } = await failure(
      openWithStart({
        sitePort,
        serveCmd: (ws, port) => {
          root = ws.root;
          return `'${process.execPath}' server.mjs ${port} started-anyway.json`;
        },
      }),
    );
    expect(exitCode).toBe(3);
    expect(message).toBe(`Port ${sitePort} is in use by another server. Leave out --port: --start picks a free port for this site.`);
    expect(message).not.toMatch(/already running/);
    expect(fs.existsSync(path.join(root, "site", "started-anyway.json"))).toBe(false);
  }, 30000);

  it("fails with exit 2 and the log's path when the command exits before the port answers", async () => {
    let logFile = "";
    const { message, exitCode } = await failure(
      openWithStart({
        serveCmd: (ws, port) => {
          logFile = path.join(ws.root, ".instafy", "agent", "logs", `preview-${port}.log`);
          return `'${process.execPath}' exits.mjs`;
        },
      }),
    );
    expect(exitCode).toBe(2);
    expect(message).toMatch(/exited \(exit status 3\) and did not answer on 127\.0\.0\.1:\d+; log: /);
    expect(message).toContain(`preview-`);
    expect(fs.readFileSync(logFile, "utf8")).toContain("boom: missing config");
  }, 30000);

  it("stops the command and fails with exit 2 when the port does not answer in time", async () => {
    // Keep the port for the whole wait. A concurrent fixture can otherwise
    // claim it and even an HTTP 404 counts as a listening site.
    const { root } = workspace();
    let probes = 0;
    const port = await listenOn(http.createServer((req) => {
      probes++;
      req.socket.destroy();
    }));
    // Exercise the start loop directly because previewOpen rejects an occupied port.
    const { message, exitCode } = await failure(
      startPreviewSite({
        root,
        port,
        sitePath: "/",
        serve: { argv: [process.execPath, "-e", "setTimeout(() => {}, 30000)"], cwd: "site" },
        timeoutMs: 1200,
      }),
    );
    expect(exitCode).toBe(2);
    expect(message).toMatch(/was stopped after 1 s and did not answer on 127\.0\.0\.1:\d+; log: .*preview-\d+\.log/);
    expect(probes).toBeGreaterThan(0);
    expect(message).toContain(`preview-${port}.log`);
  }, 30000);

  it("applies the --serve-cmd refusals before starting anything", async () => {
    for (const [serveCmd, expected] of [
      ["node server.mjs && echo hi", /not shell syntax/],
      ["node server.mjs --token hunter2", /looks like a secret/],
    ] as const) {
      const { message } = await failure(openWithStart({ serveCmd: () => serveCmd }));
      expect(message).toMatch(expected);
      expect(message).not.toContain("hunter2");
    }
    const outside = await failure(openWithStart({ cwd: () => tempDir("instafy-outside-") }));
    expect(outside.message).toMatch(/inside the space's workspace/);
    const noCommand = await failure(openWithStart({ serveCmd: () => "" }));
    expect(noCommand.exitCode).toBe(2);
    expect(noCommand.message).toMatch(/--start needs --serve-cmd/);
  }, 30000);
});

describe("instafy preview open --start picks the site's port, and close stops the site", () => {
  async function listenOn(server: http.Server): Promise<number> {
    // Never on a port `preview open` refuses (exit 3), which the operating system can pick.
    const port = await listenAvoiding(server, reservedPreviewPorts());
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return port;
  }

  function stubRathole(): string {
    const dir = tempDir("instafy-stub-rathole-");
    const file = path.join(dir, "rathole");
    const pids = path.join(dir, "pids");
    fs.writeFileSync(file, `#!/bin/sh\necho $$ >> "${pids}"\nexec sleep 30\n`, { mode: 0o755 });
    cleanups.push(() => {
      for (const pid of (fs.existsSync(pids) ? fs.readFileSync(pids, "utf8") : "").split("\n").filter(Boolean)) {
        try {
          process.kill(Number(pid), "SIGKILL");
        } catch {
          // gone
        }
      }
    });
    return file;
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** Stops a site a test started, by its own process group (it runs in its own session). */
  function stopLater(pid: number | null | undefined) {
    if (!pid) return;
    cleanups.push(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    });
  }

  async function answers(port: number): Promise<boolean> {
    try {
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      return true;
    } catch {
      return false;
    }
  }

  async function until(what: string, check: () => boolean | Promise<boolean>, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  // A site: serves its port and names itself, so a test can tell which site answers on a port.
  const SITE = [
    'import http from "node:http";',
    "const [port, name] = process.argv.slice(2);",
    'http.createServer((_req, res) => res.end(name)).listen(Number(port), "127.0.0.1");',
  ].join("\n");

  /**
   * A space with a `site` folder holding SITE, a controller that keeps a preview per port, and a HOME for the CLI
   * (`home`: another space's, as on a machine that runs several spaces as one user). With `titles`, the controller
   * also does what the server does with a port's title and its cards: an open of another title on a port whose
   * preview is open is refused (409 port_in_use, naming that card), unless it replaces it, and a preview posts one card
   * in a turn (`cards`: the cards posted).
   */
  async function space(shared: { home?: string; titles?: boolean; listed?: unknown[] } = {}) {
    const ws = workspace();
    fs.writeFileSync(path.join(ws.root, "site", "site.mjs"), SITE);
    const bodies: Array<Record<string, unknown>> = [];
    const requests: string[] = [];
    let refuse: { status: number; body: unknown } | null = null;
    const titles = new Map<number, string>();
    const cards = new Map<string, string>();
    const controller = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        const json = (status: number, payload: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        const base = `/projects/${ws.projectId}/previews`;
        if (req.method === "POST" && req.url === base) {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          bodies.push(parsed);
          if (refuse) return json(refuse.status, refuse.body);
          const port = Number(parsed["port"]);
          const holder = titles.get(port);
          if (shared.titles && holder !== undefined && holder !== parsed["title"] && !parsed["replace"]) {
            return json(409, { message: `Port ${port} already shows '${holder}'.`, code: "port_in_use", details: { port, title: holder } });
          }
          titles.set(port, String(parsed["title"]));
          // As the server does: one preview per machine and port.
          const previewId = `preview-${parsed["port"]}`;
          return json(201, {
            previewId,
            status: "active",
            credentials: { server: "127.0.0.1:7000", token: "t", service: `svc_${previewId}` },
            restartable: true,
          });
        }
        if (req.method === "GET" && req.url === base) return json(200, shared.listed ?? []);
        if (req.url?.endsWith("/close")) {
          res.writeHead(204);
          return res.end();
        }
        const ready = /\/previews\/([^/]+)\/ready$/.exec(req.url ?? "");
        if (shared.titles && ready) {
          // one card per preview in this turn: the same card again for each open after the first
          if (!cards.has(ready[1]!)) cards.set(ready[1]!, `card-${cards.size + 1}`);
          return json(200, { messageId: cards.get(ready[1]!), health: { listening: true, status: 200 } });
        }
        return json(200, { messageId: "message-1", health: { listening: true, status: 200 } });
      });
    });
    const controllerUrl = `http://127.0.0.1:${await listenOn(controller)}`;
    const home = shared.home ?? tempDir("instafy-home-");
    const rathole = stubRathole();
    const withEnv = async <T>(run: () => Promise<T>): Promise<T> => {
      const saved = { HOME: process.env.HOME, WORKSPACE_DIR: process.env.WORKSPACE_DIR };
      process.env.HOME = home;
      process.env.WORKSPACE_DIR = ws.base;
      try {
        return await run();
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    };
    const open = (params: { serveCmd?: string; cwd?: string; title?: string; port?: number; procRoot?: string; replace?: boolean; path?: string; summary?: string }) =>
      withEnv(async () => {
        const result = await previewOpen({
          project: ws.projectId,
          controllerUrl,
          controllerToken: "test-token",
          ...(params.port ? { port: params.port } : {}),
          ...(params.procRoot ? { procRoot: params.procRoot } : {}),
          ...(params.path ? { path: params.path } : {}),
          ...(params.summary ? { summary: params.summary } : {}),
          title: params.title ?? "Site preview",
          ratholeBin: rathole,
          ...(params.serveCmd === undefined ? {} : { serveCmd: params.serveCmd }),
          cwd: params.cwd ?? path.join(ws.root, "site"),
          start: true,
          startTimeoutMs: 15_000,
          thumbnail: false,
          ...(params.replace ? { replace: true } : {}),
        });
        stopLater(result.startedPid);
        return result;
      });
    // `instafy preview open --port <port>` of a site already running there: nothing is started.
    const openOnly = (params: { port: number; title: string; cwd?: string; procRoot?: string }) =>
      withEnv(() =>
        previewOpen({
          project: ws.projectId,
          controllerUrl,
          controllerToken: "test-token",
          port: params.port,
          title: params.title,
          ratholeBin: rathole,
          cwd: params.cwd ?? path.join(ws.root, "site"),
          ...(params.procRoot ? { procRoot: params.procRoot } : {}),
          thumbnail: false,
        }),
      );
    const close = (previewId: string) =>
      withEnv(() => previewClose({ previewId, project: ws.projectId, controllerUrl, controllerToken: "test-token" }));
    const state = () =>
      JSON.parse(fs.readFileSync(path.join(home, ".instafy", "cli-preview-state.json"), "utf8")) as {
        previews: Array<Record<string, unknown>>;
      };
    return {
      ws,
      home,
      bodies,
      requests,
      defaultCommand: (cwd: string) => withEnv(async () => pageServeCommand({ projectId: ws.projectId, cwd })),
      open,
      openOnly,
      close,
      state,
      cards: () => [...cards.values()],
      refuseWith: (status: number, body: unknown) => (refuse = { status, body }),
    };
  }

  async function failure(promise: Promise<unknown>): Promise<{ message: string; exitCode?: number }> {
    try {
      await promise;
    } catch (error) {
      return { message: (error as Error).message, exitCode: (error as { exitCode?: number }).exitCode };
    }
    throw new Error("expected a failure");
  }

  const node = `'${process.execPath}'`;

  it("picks a free port for a site, puts it in {port}, and gives the same site the same port next time", async () => {
    const s = await space();
    const serveCmd = `${node} site.mjs {port} lisbon`;
    const first = await s.open({ serveCmd, title: "Lisbon in 3 days" });
    expect(first.port).toBeGreaterThanOrEqual(20_000);
    expect(first.port).toBeLessThan(30_000);
    expect(first.startedPid).toEqual(expect.any(Number));
    expect(await (await fetch(`http://127.0.0.1:${first.port}/`)).text()).toBe("lisbon");
    // The recorded start command has the port in it, so a wake starts the site on the same port.
    expect(s.bodies[0]!["port"]).toBe(first.port);
    expect(s.bodies[0]!["serve"]).toEqual({ argv: [process.execPath, "site.mjs", String(first.port), "lisbon"], cwd: "site" });
    const [entry] = s.state().previews;
    expect(entry).toMatchObject({
      previewId: `preview-${first.port}`,
      localPort: first.port,
      start: { argv: [process.execPath, "site.mjs", "{port}", "lisbon"], cwd: "site" },
      startedPid: first.startedPid,
    });
    expect(String(entry!["startedCommand"])).toContain("site.mjs");

    // The same command from the same folder is the same site: its port and its preview again, nothing started.
    const again = await s.open({ serveCmd, title: "Lisbon in 3 days" });
    expect(again.port).toBe(first.port);
    expect(again.previewId).toBe(first.previewId);
    expect(again.startedPid).toBeNull();
    expect(s.state().previews[0]).toMatchObject({ startedPid: first.startedPid, startedCommand: entry!["startedCommand"] });
  }, 60000);

  it("keeps a woken site and the ability to close it when the wake has no original start command", async () => {
    const s = await space({ titles: true });
    const serveCmd = `${node} site.mjs {port} lisbon`;
    const first = await s.open({ serveCmd, title: "Lisbon" });
    const state = s.state();
    delete state.previews[0]!["start"];
    fs.writeFileSync(path.join(s.home, ".instafy", "cli-preview-state.json"), JSON.stringify(state));
    const argv = [process.execPath, "site.mjs", String(first.port), "lisbon"];
    const procRoot = fakeProc(first.port, argv, path.join(s.ws.root, "site"));
    fs.rmSync(path.join(procRoot, "301"), { recursive: true });
    fs.renameSync(path.join(procRoot, "300"), path.join(procRoot, String(first.startedPid)));
    const resumed = await s.open({ serveCmd, title: "New title", procRoot });
    expect(resumed.port).toBe(first.port);
    expect(resumed.title).toBe("Lisbon");
    expect(resumed.startedPid).toBeNull();
    expect(s.state().previews[0]).toMatchObject({
      start: { argv: [process.execPath, "site.mjs", "{port}", "lisbon"], cwd: "site" },
      startedPid: first.startedPid,
    });
    await s.close(resumed.previewId);
    expect(await answers(first.port)).toBe(false);
  }, 30000);

  it.each(["path", "title", "command"])("leaves a listed preview with a different %s alone", async (difference) => {
    const port = await listenOn(http.createServer((_req, res) => res.end("existing")));
    const listed = [{ port, path: difference === "path" ? "/elsewhere" : "/", title: difference === "title" ? "Other" : "Map" }];
    const s = await space({ listed });
    const argv = [process.execPath, "site.mjs", String(port), difference === "command" ? "porto" : "lisbon"];
    const procRoot = fakeProc(port, argv, path.join(s.ws.root, "site"));
    const opened = await s.open({ serveCmd: `${node} site.mjs {port} lisbon`, title: "Map", procRoot });
    expect(opened.port).not.toBe(port);
    expect(s.bodies.map((body) => body["port"])).toEqual([opened.port]);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("existing");
  }, 30000);

  it("gives every site its own port, and never shows one site on another's port", async () => {
    const s = await space();
    const map = await s.open({ serveCmd: `${node} site.mjs {port} map`, title: "Lisbon in 3 days" });
    // Another site gets a port of its own.
    const compare = await s.open({ serveCmd: `${node} site.mjs {port} compare`, title: "Roborock comparison" });
    expect(compare.port).not.toBe(map.port);
    expect(await (await fetch(`http://127.0.0.1:${map.port}/`)).text()).toBe("map");
    expect(await (await fetch(`http://127.0.0.1:${compare.port}/`)).text()).toBe("compare");
    expect(compare.previewId).not.toBe(map.previewId);

    // Asked for the map's port, the comparison is refused, with the map named; nothing reaches the server.
    const before = s.bodies.length;
    const refused = await failure(
      s.open({ serveCmd: `${node} site.mjs {port} compare`, title: "Roborock comparison", port: map.port }),
    );
    expect(refused.exitCode).toBe(3);
    expect(refused.message).toBe(
      `Port ${map.port} already shows 'Lisbon in 3 days'. Leave out --port: --start picks a free port for this site.`,
    );
    expect(s.bodies.length).toBe(before);
    expect(await (await fetch(`http://127.0.0.1:${map.port}/`)).text()).toBe("map");
  }, 60000);

  it("moves on from a port another server took, even when it is the site's own first port", async () => {
    const s = await space();
    const serveCmd = `${node} site.mjs {port} hello`;
    // Whatever runs on this site's first port, it is not this site.
    const first = preferredSitePort({ argv: [process.execPath, "site.mjs", "{port}", "hello"], cwd: "site" });
    const squatter = http.createServer((_req, res) => res.end("squatter"));
    squatter.listen(first, "127.0.0.1");
    await once(squatter, "listening");
    cleanups.push(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
    const opened = await s.open({ serveCmd, title: "Hello page" });
    expect(opened.port).not.toBe(first);
    expect(await (await fetch(`http://127.0.0.1:${opened.port}/`)).text()).toBe("hello");
    expect(await (await fetch(`http://127.0.0.1:${first}/`)).text()).toBe("squatter");
  }, 60000);

  it("needs {port} in --serve-cmd when it picks the port, and starts nothing without it", async () => {
    const s = await space();
    const { message } = await failure(s.open({ serveCmd: `${node} site.mjs 4173 fixed` }));
    expect(message).toMatch(/--serve-cmd needs \{port\} where the site's port goes/);
    expect(message).not.toMatch(/python/);
    expect(s.requests).toEqual([]);
  }, 30000);

  /**
   * An `instafy` on PATH that stands in for Instafy's page server: it writes down the arguments and the folder it was
   * started with (`calls`), and answers on the port after `--port`.
   */
  function fakeInstafy() {
    const dir = tempDir("instafy-fake-bin-");
    const calls = path.join(dir, "calls");
    fs.writeFileSync(
      path.join(dir, "server.mjs"),
      [
        'import fs from "node:fs";',
        'import http from "node:http";',
        "const args = process.argv.slice(2);",
        `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");`,
        'http.createServer((_req, res) => res.end("page")).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");',
      ].join("\n"),
    );
    fs.writeFileSync(path.join(dir, "instafy"), `#!/bin/sh\nexec '${process.execPath}' '${path.join(dir, "server.mjs")}' "$@"\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${saved ?? ""}`;
    cleanups.push(() => {
      process.env.PATH = saved;
    });
    return () =>
      (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[]; cwd: string });
  }

  /** A folder of the space's workspace holding `files`. */
  function folderWith(root: string, folder: string, files: string[]): string {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(dir, file), file === "site.mjs" ? SITE : "<h1>Hours</h1>");
    return dir;
  }

  it("starts Instafy's page server for a page's folder with no toolchain when --serve-cmd is left out", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const opened = await s.open({ cwd: page, title: "Bookshop hours" });
    expect(opened.startedPid).toEqual(expect.any(Number));
    // The binder's own serve command, from the page's folder, as `instafy bind card` runs it.
    expect(calls()).toEqual([{ args: ["bind", "serve", ".", "--port", String(opened.port), "--preview"], cwd: page }]);
    expect(s.bodies[0]!["serve"]).toEqual({
      argv: ["instafy", "bind", "serve", ".", "--port", String(opened.port), "--preview"],
      cwd: "sites/hours",
    });
    // The space's record of its pages names Instafy's page server, which is what lists the page in later turns.
    const record = JSON.parse(fs.readFileSync(path.join(s.ws.root, ".instafy", "pages", "pages.json"), "utf8")) as {
      pages: Array<Record<string, unknown>>;
    };
    expect(record.pages).toEqual([expect.objectContaining({ folder: "sites/hours", title: "Bookshop hours", server: ["instafy", "bind"] })]);
  }, 60000);

  it("still needs --serve-cmd anywhere that is not a page's folder with no toolchain", async () => {
    const s = await space();
    const calls = fakeInstafy();
    for (const cwd of [
      folderWith(s.ws.root, "sites/app", ["index.html", "package.json"]),
      folderWith(s.ws.root, "sites/empty", ["notes.txt"]),
      folderWith(s.ws.root, "sites/gallery/first", ["index.html"]),
      folderWith(s.ws.root, "site", ["index.html"]),
      folderWith(s.ws.root, ".", ["index.html"]),
    ]) {
      const refused = await failure(s.open({ cwd }));
      expect(refused.exitCode, cwd).toBe(2);
      expect(refused.message, cwd).toBe('--start needs --serve-cmd "<command>" to start the site.');
    }
    expect(calls()).toEqual([]);
    expect(s.requests).toEqual([]);
  }, 30000);

  it("still needs --serve-cmd in a page's folder another command serves, and starts no second server there", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const record = path.join(s.ws.root, ".instafy", "pages", "pages.json");
    const refusedIn = async (cwd: string) => {
      const requests = s.requests.length;
      const refused = await failure(s.open({ cwd, title: "Trip" }));
      expect(refused.exitCode).toBe(2);
      expect(refused.message).toBe('--start needs --serve-cmd "<command>" to start the site.');
      expect(calls()).toEqual([]);
      expect(s.requests.length).toBe(requests);
    };

    // A preview of this space started in the folder with the site's own command: the site runs, and its row in the
    // space's record of its pages is gone (a new disk, say).
    const running = folderWith(s.ws.root, "sites/trip", ["index.html", "site.mjs"]);
    const first = await s.open({ cwd: running, serveCmd: `${node} site.mjs {port} own`, title: "Trip" });
    fs.rmSync(record);
    await refusedIn(running);
    expect(await (await fetch(`http://127.0.0.1:${first.port}/`)).text()).toBe("own");
    expect(s.state().previews).toHaveLength(1);
    expect(fs.existsSync(record)).toBe(false);

    // The record names the command that serves the folder: its site has stopped and no preview shows it.
    const stopped = folderWith(s.ws.root, "sites/walk", ["index.html", "site.mjs"]);
    const second = await s.open({ cwd: stopped, serveCmd: `${node} site.mjs {port} own`, title: "Walk" });
    await s.close(second.previewId);
    await until("the site to stop", () => !isAlive(second.startedPid!));
    const before = fs.readFileSync(record, "utf8");
    expect(JSON.parse(before).pages).toEqual([expect.objectContaining({ folder: "sites/walk", server: [path.basename(process.execPath), "site.mjs"] })]);
    await refusedIn(stopped);
    expect(fs.readFileSync(record, "utf8")).toBe(before);
    expect(await answers(second.port)).toBe(false);
  }, 60000);

  it("recognizes the Node listener of an installed command after losing local preview state", async () => {
    const port = await listenOn(http.createServer((_req, res) => res.end("page")));
    const listed = [{ port, title: "Site preview", path: "/" }];
    const s = await space({ titles: true, listed });
    const cwd = path.join(s.ws.root, "site");
    const root = tempDir("instafy packs ");
    const dir = path.join(root, "tour");
    const bin = path.join(root, ".bin");
    const script = path.join(dir, "host.mjs");
    const manifest = path.join(dir, ".instafy-pack.json");
    const launcher = path.join(bin, "tour");
    const shim = `#!/bin/sh\n# instafy:managed-pack-bin tour 1.0.0\nexec node '${script}' "$@"\n`;
    fs.mkdirSync(dir);
    fs.mkdirSync(bin);
    fs.writeFileSync(script, "");
    const pack = { schema: 1, name: "tour", version: "1.0.0", bin: { tour: "host.mjs" } };
    fs.writeFileSync(manifest, JSON.stringify(pack));
    fs.writeFileSync(launcher, shim, { mode: 0o755 });
    const old = { PATH: process.env.PATH, INSTAFY_SKILL_PACKS_DIR: process.env.INSTAFY_SKILL_PACKS_DIR };
    const args = ["host", ".", "--port", String(port)];
    const live = ["node", script, ...args];
    const open = (argv = live, working = cwd) =>
      s.open({ port, cwd, serveCmd: "tour host . --port {port}", procRoot: fakeProc(port, argv, working) });
    const refuse = async (argv = live, working = cwd) => {
      expect((await failure(open(argv, working))).message).toMatch(/in use by another server/);
    };
    try {
      process.env.INSTAFY_SKILL_PACKS_DIR = root;
      process.env.PATH = bin + path.delimiter + old.PATH;
      await refuse(live, workspace().root);
      await refuse([...live, "--edit"]);
      await refuse(["node", path.join(cwd, "host.mjs"), ...args]);
      await refuse(["node", script, ...args.slice(0, -1), "1"]);
      await refuse(["other", script, ...args]);
      fs.writeFileSync(manifest, JSON.stringify({ ...pack, schema: 2 }));
      await refuse();
      fs.writeFileSync(manifest, JSON.stringify({ ...pack, bin: { tour: "different.mjs" } }));
      await refuse();
      fs.writeFileSync(manifest, JSON.stringify(pack));
      const elsewhere = path.join(root, "elsewhere");
      fs.renameSync(dir, elsewhere);
      fs.symlinkSync(elsewhere, dir, "dir");
      await refuse();
      fs.unlinkSync(dir);
      fs.renameSync(elsewhere, dir);
      fs.writeFileSync(launcher, shim.replace("1.0.0", "0.9.0"));
      await refuse();
      fs.writeFileSync(launcher, shim);
      fs.writeFileSync(path.join(cwd, "tour"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      process.env.PATH = "." + path.delimiter + process.env.PATH;
      await refuse();
      fs.unlinkSync(path.join(cwd, "tour"));
      fs.mkdirSync(path.join(cwd, "tour"));
      expect(s.bodies).toHaveLength(0);
      const again = await open();
      expect(again.startedPid).toBeNull();
      expect(s.bodies[0]!["serve"]).toEqual({ argv: ["tour", ...args], cwd: "site" });
      // A new HOME has only the controller's list. The original port need not be the preferred one.
      fs.unlinkSync(path.join(s.home, ".instafy", "cli-preview-state.json"));
      const listedOpen = await s.open({ cwd, serveCmd: "tour host . --port {port}", procRoot: fakeProc(port, live, cwd) });
      expect(listedOpen.port).toBe(port);
      expect(listedOpen.startedPid).toBeNull();
      expect(s.cards()).toEqual(["card-1"]);
    } finally {
      for (const [name, value] of Object.entries(old)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 30000);

  it("recognizes Bind in compact page records without inferring it from any Node script with the same name", async () => {
    const s = await space();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const file = path.join(s.ws.root, ".instafy", "pages", "pages.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const command = (server: unknown) => {
      fs.writeFileSync(file, JSON.stringify({ version: 1, pages: [{ folder: "sites/hours", server }] }));
      return s.defaultCommand(page);
    };
    const bin = "/opt/instafy/dist/bind/bin/instafy-bind.mjs";
    for (const server of [
      ["node", bin], ["node", "/repo/packages/instafy-bind/bin/instafy-bind.mjs"],
      ["instafy-bind", "serve"], ["instafy-bind.mjs", "serve"],
    ]) {
      expect(await command(server), JSON.stringify(server)).toBe("instafy bind serve . --port {port} --preview");
    }
    for (const server of [
      ["node", "server.mjs"], ["node", "/app/instafy-bind.mjs"], ["node", "dist/bind/bin/instafy-bind.mjs"],
      ["node", "/app/../dist/bind/bin/instafy-bind.mjs"], ["node", null, bin], ["node", bin, "check"],
      ["python", bin], ["instafy-bind", "check"], ["instafy", null, "bind"],
    ]) {
      expect(await command(server), JSON.stringify(server)).toBeNull();
    }
  });

  it("reuses a bundled Bind listener discovered by --port on a later default --start", async () => {
    const s = await space({ titles: true });
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const port = await listenOn(http.createServer((_req, res) => res.end("page")));
    const bin = "/opt/instafy/dist/bind/bin/instafy-bind.mjs";
    const argv = [process.execPath, bin, "serve", ".", "--port", String(port), "--preview"];
    const procRoot = fakeProc(port, argv, page);
    const first = await s.openOnly({ cwd: page, title: "Hours", port, procRoot });
    expect(s.bodies[0]!["serve"]).toEqual({ argv, cwd: "sites/hours" });
    const file = path.join(s.ws.root, ".instafy", "pages", "pages.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).pages[0].server).toEqual(["node", bin]);

    // A listener must match the complete command, even when the page record identifies Bind.
    for (const other of [
      [process.execPath, bin, "check", ...argv.slice(3)],
      [process.execPath, "/app/instafy-bind.mjs", ...argv.slice(2)],
      ["/app/instafy-bind.mjs", ...argv.slice(2)],
      [...argv, "--extra"], [...argv.slice(0, 5), "1", "--preview"],
    ]) {
      const refused = await failure(s.open({ cwd: page, title: "Hours", port, procRoot: fakeProc(port, other, page) }));
      expect(refused.message).toMatch(/already shows/);
    }
    const state = s.state();
    state.previews.unshift({ ...state.previews[0], previewId: "bad-port", localPort: -1 });
    fs.writeFileSync(path.join(s.home, ".instafy", "cli-preview-state.json"), JSON.stringify(state));
    const wrongPath = await failure(s.open({ cwd: page, title: "More", path: "/more", procRoot }));
    expect(wrongPath.message).toMatch(/already shows/);
    const again = await s.open({ cwd: page, title: "New hours", procRoot });
    expect(again.previewId).toBe(first.previewId);
    expect(again.title).toBe("Hours");
    expect(s.cards()).toEqual(["card-1"]);
    expect(again.startedPid).toBeNull();
    expect(calls()).toEqual([]);
  }, 30000);

  it("refuses a duplicate default Bind start for a live non-default command, but ignores a reassigned port", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const port = await listenOn(http.createServer((_req, res) => res.end("page")));
    const argv = [process.execPath, "/opt/instafy/dist/bind/bin/instafy-bind.mjs", "serve", ".", "--port", String(port)];
    const procRoot = fakeProc(port, argv, page);
    await s.openOnly({ cwd: page, title: "Hours", port, procRoot });
    const refused = await failure(s.open({ cwd: page, procRoot }));
    expect(refused.message).toContain(`--port ${port}`);
    expect(refused.message).toContain("--serve-cmd");
    expect(s.bodies).toHaveLength(1);
    expect(calls()).toEqual([]);

    // The local preview record is stale: another space now holds the port in a folder with the same name.
    const other = folderWith(workspace().root, "sites/hours", ["index.html"]);
    const opened = await s.open({ cwd: page, procRoot: fakeProc(port, argv, other) });
    expect(opened.port).not.toBe(port);
    expect(calls()).toHaveLength(1);
  }, 30000);

  it("prefers an exact live page server over a more recent non-default listener", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const port = await listenOn(http.createServer((_req, res) => res.end("first")));
    const other = await listenOn(http.createServer((_req, res) => res.end("second")));
    const bind = ["instafy-bind", "serve", ".", "--port"];
    const procRoot = fakeProc(port, [...bind, String(port), "--preview"], page, { port: other, argv: [...bind, String(other)] });
    const first = await s.openOnly({ cwd: page, title: "Hours", port, procRoot });
    await s.openOnly({ cwd: page, title: "Other", port: other, procRoot });
    const again = await s.open({ cwd: page, title: "Hours", procRoot });
    expect(again.previewId).toBe(first.previewId);
    expect(calls()).toEqual([]);
  }, 30000);

  it("recognizes an earlier explicit Bind start only with the default arguments", async () => {
    const s = await space();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const port = await listenOn(http.createServer((_req, res) => res.end("page")));
    const argv = ["/usr/bin/instafy-bind", "serve", ".", "--port", "{port}", "--preview"];
    const procRoot = fakeProc(port, argv.map((word) => word === "{port}" ? String(port) : word), page);
    const first = await s.open({ cwd: page, port, procRoot, serveCmd: argv.join(" ") });
    expect(s.state().previews[0]!["start"]).toEqual({ argv, cwd: "sites/hours" });
    const again = await s.open({ cwd: page, procRoot });
    expect(again.previewId).toBe(first.previewId);
    expect(again.startedPid).toBeNull();
  }, 30000);

  it("uses the page server already running in a page's folder, however its card was first opened", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    // As `instafy bind card` opens it.
    const first = await s.open({ cwd: page, serveCmd: "instafy bind serve . --port {port} --preview", title: "Bookshop hours" });
    const again = await s.open({ cwd: page, title: "Bookshop hours" });
    expect(again.port).toBe(first.port);
    expect(again.previewId).toBe(first.previewId);
    expect(again.startedPid).toBeNull();
    expect(calls()).toHaveLength(1);
  }, 60000);

  it("runs a --serve-cmd as given in a page's folder too", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html", "site.mjs"]);
    const opened = await s.open({ cwd: page, serveCmd: `${node} site.mjs {port} own` });
    expect(await (await fetch(`http://127.0.0.1:${opened.port}/`)).text()).toBe("own");
    expect(s.bodies[0]!["serve"]).toEqual({ argv: [process.execPath, "site.mjs", String(opened.port), "own"], cwd: "sites/hours" });
    expect(calls()).toEqual([]);
  }, 60000);

  // A page to share went out saying a journey planner nobody ran was "checked 20 Nov 2026": its check had named that
  // line, and the turn ran the check and this command joined by ";". Another page, written by hand with no starter,
  // never met a check at all. The card's own command reads a page Instafy's page server serves as that check does.
  it("posts no card for a page of Instafy's page server that says \"checked <date>\" in typed words, and answers with its check's lines", async () => {
    const s = await space();
    const calls = fakeInstafy();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    const html = (caption: string) =>
      `<!doctype html>\n<title>Museum hours</title>\n<main><h1>Museum hours</h1><p>Thursday: 10 am–8 pm</p>\n<p><a href="https://transit.example/planner">City timetable</a>${caption}</p></main>\n`;
    fs.writeFileSync(path.join(page, "index.html"), html(" · checked 20 Nov 2026; route details not confirmed"));
    const record = path.join(s.ws.root, ".instafy", "pages", "pages.json");
    const lines = [
      "No card was posted for this page.",
      'TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:',
      '- index.html: delete "checked 20 Nov 2026", from "City timetable · checked 20 Nov 2026; route details not confirmed".',
    ];
    const waits = "next: delete the typed words named above, then check again: the page's card waits until they are gone";
    const rewording = "Rewording a line around those words never passes: only deleting them does.";

    // The card's command as a check names it, and as `--start` alone runs it in a page's folder.
    const first = await failure(s.open({ cwd: page, serveCmd: "instafy bind serve . --port {port} --preview", title: "Museum hours" }));
    expect(first.exitCode).toBe(1);
    expect(first.message.split("\n").slice(0, 3)).toEqual(lines);
    expect(first.message.split("\n").slice(-2)).toEqual([rewording, waits]);
    const second = await failure(s.open({ cwd: page, title: "Museum hours" }));
    expect(second.exitCode).toBe(1);
    expect(second.message.split("\n").slice(0, 3)).toEqual(lines);
    expect(second.message.split("\n").slice(-2)).toEqual([rewording, waits]);
    // nor does the command keep anything of its own in the page's folder
    expect(fs.existsSync(path.join(page, ".bind"))).toBe(false);
    // Nothing was started, asked of the server or written down.
    expect(calls()).toEqual([]);
    expect(s.requests).toEqual([]);
    expect(fs.existsSync(record)).toBe(false);
    expect(fs.existsSync(path.join(s.home, ".instafy", "cli-preview-state.json"))).toBe(false);

    // Another server's site is its own to check: the same page served by its own command opens.
    fs.writeFileSync(path.join(page, "site.mjs"), SITE);
    const own = await s.open({ cwd: page, serveCmd: `${node} site.mjs {port} own`, title: "Museum hours" });
    expect(await (await fetch(`http://127.0.0.1:${own.port}/`)).text()).toBe("own");
    await s.close(own.previewId);
    fs.rmSync(record);

    // With the words deleted and the planner linked by its name, the card is posted.
    fs.writeFileSync(path.join(page, "index.html"), html(" · not run"));
    const opened = await s.open({ cwd: page, serveCmd: "instafy bind serve . --port {port} --preview", title: "Museum hours" });
    expect(calls()).toEqual([{ args: ["bind", "serve", ".", "--port", String(opened.port), "--preview"], cwd: page }]);
    expect(JSON.parse(fs.readFileSync(record, "utf8")).pages).toEqual([expect.objectContaining({ folder: "sites/hours", title: "Museum hours" })]);
  }, 60000);

  it("reads a page server already running on the port the same way, from its process", async () => {
    const s = await space();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    fs.writeFileSync(path.join(page, "index.html"), "<!doctype html>\n<title>Museum hours</title>\n<p>Hours · checked 20 Nov 2026 on museum.example</p>\n");
    const port = await listenOn(http.createServer((_req, res) => res.end("page")));
    const binder = [process.execPath, "/opt/instafy/dist/bind/bin/instafy-bind.mjs", "serve", ".", "--port", String(port), "--preview"];
    const refused = await failure(s.openOnly({ port, title: "Museum hours", cwd: page, procRoot: fakeProc(port, binder, page) }));
    expect(refused.exitCode).toBe(1);
    expect(refused.message.split("\n").slice(0, 3)).toEqual([
      "No card was posted for this page.",
      'TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:',
      '- index.html: delete "checked 20 Nov 2026 on museum.example", from "Hours · checked 20 Nov 2026 on museum.example".',
    ]);
    expect(s.requests).toEqual([]);
    // Another command's site on the port opens as it did.
    const other = await s.openOnly({ port, title: "Museum hours", cwd: page, procRoot: fakeProc(port, [process.execPath, "site.mjs", String(port)], page) });
    expect(other.port).toBe(port);
  }, 30000);

  // Only a Linux space lets the command read the process on a port, so on a Mac a page server already running there
  // was never read, and its card went up with typed words on it. Where the process can't be read, the page server's
  // own record of itself (.bind/server.json, which `instafy bind serve` writes in the folder it serves and removes when
  // it stops) names the page on that port.
  it("reads a page server already running on the port from its own record where its process can't be read", async () => {
    const s = await space();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    fs.writeFileSync(path.join(page, "index.html"), "<!doctype html>\n<title>Museum hours</title>\n<p>Hours · checked 20 Nov 2026 on museum.example</p>\n");
    const port = await listenOn(http.createServer((_req, res) => res.end("page")));
    // a /proc that shows no process on the port, as on a machine whose processes can't be read this way
    const unread = tempDir("instafy-proc-");
    const record = (on: number, pid: number) => {
      fs.mkdirSync(path.join(page, ".bind"), { recursive: true });
      fs.writeFileSync(path.join(page, ".bind", "server.json"), JSON.stringify({ pid, url: `http://127.0.0.1:${on}`, sites: [{ name: "hours", prefix: "", dir: page }] }));
    };
    record(port, process.pid);
    const refused = await failure(s.openOnly({ port, title: "Museum hours", cwd: page, procRoot: unread }));
    expect(refused.exitCode).toBe(1);
    expect(refused.message.split("\n").slice(0, 3)).toEqual([
      "No card was posted for this page.",
      'TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:',
      '- index.html: delete "checked 20 Nov 2026 on museum.example", from "Hours · checked 20 Nov 2026 on museum.example".',
    ]);
    expect(s.requests).toEqual([]);
    // A record of a server that has stopped, or of another port, names no page on this one: the card is posted.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid!;
    record(port, gone);
    const opened = await s.openOnly({ port, title: "Museum hours", cwd: page, procRoot: unread });
    expect(opened.port).toBe(port);
    await s.close(opened.previewId);
    record(port + 1, process.pid);
    expect((await s.openOnly({ port, title: "Museum hours", cwd: page, procRoot: unread })).port).toBe(port);
  }, 30000);

  // A card shows one line under its title, the command's --summary: typed there, "checked <date>" reached the card of a
  // page whose own words were fine.
  it("reads the card's --summary for typed words too, for a page of Instafy's page server only", async () => {
    const s = await space();
    const page = folderWith(s.ws.root, "sites/hours", ["index.html"]);
    fs.writeFileSync(path.join(page, "index.html"), "<!doctype html>\n<title>Museum hours</title>\n<p>Thursday: 10 am–8 pm</p>\n");
    const refused = await failure(
      s.open({ cwd: page, serveCmd: "instafy bind serve . --port {port} --preview", title: "Museum hours", summary: "3 museums · prices seen 20 Nov" }),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.message.split("\n").slice(0, 3)).toEqual([
      "No card was posted for this page.",
      'TYPED: 1 line(s) say "checked <date>" or "seen <date>" in typed words. Delete those words from each:',
      '- --summary: delete "seen 20 Nov", from "3 museums · prices seen 20 Nov".',
    ]);
    expect(s.requests).toEqual([]);
    // another command's site is its own to check
    fs.writeFileSync(path.join(page, "site.mjs"), SITE);
    const own = await s.open({ cwd: page, serveCmd: `${node} site.mjs {port} own`, title: "Museum hours", summary: "3 museums · prices seen 20 Nov" });
    expect(await (await fetch(`http://127.0.0.1:${own.port}/`)).text()).toBe("own");
  }, 60000);

  it("reads the folder Instafy's page server serves from its command, and no other command's", () => {
    const root = tempDir("instafy-pages-");
    fs.mkdirSync(path.join(root, "sites", "hours"), { recursive: true });
    const folder = path.join(root, "sites", "hours");
    expect(pageServerFolder(["instafy", "bind", "serve", ".", "--port", "{port}", "--preview"], folder)).toBe(folder);
    expect(pageServerFolder(["/usr/local/bin/instafy", "bind", "serve", "--port", "4180", "--preview", "sites/hours"], root)).toBe(folder);
    expect(pageServerFolder([process.execPath, "/opt/instafy/dist/bind/bin/instafy-bind.mjs", "serve", "sites/hours", "--preview"], root)).toBe(folder);
    expect(pageServerFolder(["instafy-bind", "serve", "nowhere", "--preview"], root)).toBeNull();
    for (const other of [
      [process.execPath, "site.mjs", "4180"],
      ["npm", "run", "serve"],
      ["uw", "host", "serve", "."],
      ["instafy", "preview", "serve", "."],
    ]) {
      expect(pageServerFolder(other, folder), other.join(" ")).toBeNull();
    }
  });

  it("asks the server to show the site in place of another one only with --replace", async () => {
    const s = await space();
    await s.open({ serveCmd: `${node} site.mjs {port} a`, title: "A" });
    expect(s.bodies[0]).not.toHaveProperty("replace");
    await s.open({ serveCmd: `${node} site.mjs {port} b`, title: "B", replace: true });
    expect(s.bodies[1]!["replace"]).toBe(true);
  }, 60000);

  // A page's check posted its card, then the turn opened the same page under another title: the server refused it as
  // another site's card ("Pass --replace if this site replaces that one…"), and the reply told the person the page
  // "wasn't opened separately". The open keeps the card's title and says its card is already in the chat; a site with
  // no card still gets one.
  it("opens a site whose card is in the chat under that card's title, posts no second card, and says so", async () => {
    const s = await space({ titles: true });
    const serveCmd = `${node} site.mjs {port} laptops`;
    const first = await s.open({ serveCmd, title: "Framework Laptop 13 vs 16" });
    expect(first.note).toBeUndefined();
    expect(s.cards()).toEqual(["card-1"]);

    const again = await s.open({ serveCmd, title: "Framework 13 vs 16" });
    expect(again.note).toBe("Its card is already in the chat.");
    expect(again.title).toBe("Framework Laptop 13 vs 16");
    expect([again.port, again.previewId, again.messageId]).toEqual([first.port, first.previewId, first.messageId]);
    expect(s.cards()).toEqual(["card-1"]);
    // asked under the new title first, then under the card's own, which the server takes as this same site's
    expect(s.bodies.map((body) => body["title"])).toEqual(["Framework Laptop 13 vs 16", "Framework 13 vs 16", "Framework Laptop 13 vs 16"]);
    expect(s.bodies.some((body) => "replace" in body)).toBe(false);
    expect(s.state().previews.find((entry) => entry["previewId"] === first.previewId)).toMatchObject({ title: "Framework Laptop 13 vs 16", messageId: "card-1" });
    // the same title again gets the same answer
    expect((await s.open({ serveCmd, title: "Framework Laptop 13 vs 16" })).note).toBe("Its card is already in the chat.");

    // printed, that one line is the whole answer
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => void lines.push(String(line));
    try {
      printPreviewOpen(again, false);
    } finally {
      console.log = log;
    }
    expect(lines).toEqual(["Its card is already in the chat."]);

    // a site with no card gets its own, as before
    const other = await s.open({ serveCmd: `${node} site.mjs {port} other`, title: "Another page" });
    expect(other.note).toBeUndefined();
    expect(other.port).not.toBe(first.port);
    expect(s.cards()).toEqual(["card-1", "card-2"]);
  }, 60000);

  // Another page of the same server (`--path`, or one site of a folder of sites) is not this card: opened under the
  // first page's title, it would move that card, in every chat that shows it, to the other page. It is refused, as it
  // was before an open kept its card's title.
  it("refuses another page of the same server under the first page's title, and moves no card", async () => {
    const s = await space({ titles: true });
    const serveCmd = `${node} site.mjs {port} trip`;
    const first = await s.open({ serveCmd, title: "Trip overview" });
    const refused = await failure(s.open({ serveCmd, title: "Packing list", path: "/packing.html" }));
    expect(refused.exitCode).toBe(3);
    expect(refused.message).toMatch(/^Port \d+ already shows 'Trip overview'\./);
    expect(s.bodies.map((body) => [body["title"], body["path"]])).toEqual([
      ["Trip overview", "/"],
      ["Packing list", "/packing.html"],
    ]);
    expect(s.cards()).toEqual(["card-1"]);
    expect(s.state().previews.find((entry) => entry["previewId"] === first.previewId)).toMatchObject({ title: "Trip overview", path: "/" });
  }, 60000);

  // The card already in the chat is the answer, but never in place of what the site still needs: a site that doesn't
  // answer, answers with an error, or can't be started again by Open.
  it("says a card is already in the chat and still says the site doesn't answer", () => {
    const print = (result: Record<string, unknown>) => {
      const lines: string[] = [];
      const log = console.log;
      console.log = (line: unknown) => void lines.push(String(line).replace(/\u001b\[[0-9;]*m/g, ""));
      try {
        printPreviewOpen({ previewId: "preview-1", title: "Laptops", port: 24129, path: "/", messageId: "card-1", viewerHostSuffix: null, ...result } as never, false);
      } finally {
        console.log = log;
      }
      return lines;
    };
    const quiet = { note: "Its card is already in the chat.", status: "live", httpStatus: 200, restartable: true };
    expect(print(quiet)).toEqual(["Its card is already in the chat."]);
    expect(print({ ...quiet, status: "not_responding", httpStatus: 500, restartable: false, restartNote: "the server did not record a start command" })).toEqual([
      "Its card is already in the chat.",
      "Not responding yet: Laptops (port 24129).",
      "The site answered HTTP 500 through the preview.",
      "When the process that started it exits, or the space sleeps, Open cannot start the site by itself: the server did not record a start command.",
    ]);
  });

  it("says what the server says when another site's preview holds the port, and stops the site it started for it", async () => {
    const s = await space();
    s.refuseWith(409, { message: "Port 24242 already shows 'Lisbon in 3 days'.", code: "port_in_use" });
    const { message, exitCode } = await failure(s.open({ serveCmd: `${node} site.mjs {port} late`, title: "Roborock comparison" }));
    expect(exitCode).toBe(3);
    expect(message).toMatch(/^Port 24242 already shows 'Lisbon in 3 days'\. .*--replace/);
    // It picked that port itself, so leaving out --port again would only pick it again: never sent back there.
    expect(message).not.toMatch(/without --port/);
    expect(message).toMatch(/a title of its own/);
    const port = Number(s.bodies[0]!["port"]);
    // No card shows it, so it does not keep the port.
    await until("the started site to stop", async () => !(await answers(port)));
    expect(await portIsFree(port)).toBe(true);

    // On a port given by hand, leaving out --port is the way to a port of its own.
    const given = await freePort();
    const byHand = await failure(s.open({ serveCmd: `${node} site.mjs {port} late`, title: "Roborock comparison", port: given }));
    expect(byHand.exitCode).toBe(3);
    expect(byHand.message).toMatch(/without --port/);
  }, 60000);

  // A map turn ran its card's command in the space's top-level folder: the server it started answered 404 there, the
  // card opened a "not found" page, and that server went on serving the whole space under a card the chat no longer
  // showed.
  it("posts no card for a page that answers 404, says so, and stops the server it started for it", async () => {
    const s = await space();
    fs.writeFileSync(
      path.join(s.ws.root, "site", "nothing.mjs"),
      [
        'import http from "node:http";',
        "const [port] = process.argv.slice(2);",
        'http.createServer((_req, res) => { res.statusCode = 404; res.end("Not found"); }).listen(Number(port), "127.0.0.1");',
      ].join("\n"),
    );
    const { message, exitCode } = await failure(s.open({ serveCmd: `${node} nothing.mjs {port}`, title: "A page" }));
    expect(exitCode).toBe(2);
    expect(message).toMatch(
      /^The page at http:\/\/127\.0\.0\.1:\d+\/ answered HTTP 404: there is no page there, so no card was posted, and the server this command started was stopped\. /,
    );
    // Nothing was asked of the server: no preview and no card.
    expect(s.requests.filter((line) => line.startsWith("POST"))).toEqual([]);
    const [log] = fs.readdirSync(path.join(s.ws.root, ".instafy", "agent", "logs"));
    const port = Number(/^preview-(\d+)\.log$/.exec(log!)![1]);
    expect(message).toContain(`127.0.0.1:${port}/`);
    await until("the started site to stop", async () => !(await answers(port)));
    expect(await portIsFree(port)).toBe(true);

    // A server this command did not start is left running.
    const running = await listenOn(
      http.createServer((_req, res) => {
        res.statusCode = 404;
        res.end();
      }),
    );
    const byHand = await failure(s.openOnly({ port: running, title: "A page" }));
    expect(byHand.exitCode).toBe(2);
    expect(byHand.message).toMatch(/answered HTTP 404: there is no page there, so no card was posted\. Run the command inside the site's own folder/);
    expect(await answers(running)).toBe(true);
    expect(s.requests.filter((line) => line.startsWith("POST"))).toEqual([]);
  }, 60000);

  it("never takes another space's site on this machine for this one, even from the same command and folder name, and close never stops it", async () => {
    // Two spaces run on one machine as one user (a desktop runtime): one HOME, so one CLI state, and one set of ports.
    const WHO = [
      'import fs from "node:fs";',
      'import http from "node:http";',
      "const [port] = process.argv.slice(2);",
      'http.createServer((_req, res) => res.end(fs.readFileSync("who.txt", "utf8"))).listen(Number(port), "127.0.0.1");',
    ].join("\n");
    const a = await space();
    const b = await space({ home: a.home });
    for (const [s, who] of [
      [a, "space A"],
      [b, "space B"],
    ] as const) {
      fs.writeFileSync(path.join(s.ws.root, "site", "who.mjs"), WHO);
      fs.writeFileSync(path.join(s.ws.root, "site", "who.txt"), who);
    }
    const serveCmd = `${node} who.mjs {port}`;
    const mine = await a.open({ serveCmd, title: "Hello page" });
    expect(await (await fetch(`http://127.0.0.1:${mine.port}/`)).text()).toBe("space A");

    // The same command from a folder of the same name in another space is another site: its own port and process.
    const theirs = await b.open({ serveCmd, title: "Hello page" });
    expect(theirs.port).not.toBe(mine.port);
    expect(theirs.startedPid).toEqual(expect.any(Number));
    expect(theirs.startedPid).not.toBe(mine.startedPid);
    expect(await (await fetch(`http://127.0.0.1:${theirs.port}/`)).text()).toBe("space B");

    // Closing the other space's preview stops its own site, never this space's.
    const closed = await b.close(theirs.previewId);
    expect(closed.siteStopped).toBe(true);
    await until("the other space's site to stop", async () => !(await answers(theirs.port)));
    expect(await (await fetch(`http://127.0.0.1:${mine.port}/`)).text()).toBe("space A");
    expect(isAlive(mine.startedPid!)).toBe(true);
  }, 60000);

  it("a preview of another space's site, opened without --start, never takes that site's record, so its close leaves the site running", async () => {
    const a = await space();
    const b = await space({ home: a.home });
    const mine = await a.open({ serveCmd: `${node} site.mjs {port} hello`, title: "Hello page" });
    // The other space shows that port by hand: it started nothing there.
    const shown = await b.openOnly({ port: mine.port, title: "Their page" });
    expect(shown.startedPid).toBeUndefined();
    const closed = await b.close(shown.previewId);
    expect(closed.siteStopped).toBe(false);
    expect(isAlive(mine.startedPid!)).toBe(true);
    expect(await (await fetch(`http://127.0.0.1:${mine.port}/`)).text()).toBe("hello");
  }, 60000);

  it("refuses another space's site on a port given by hand, without naming that space's preview", async () => {
    const a = await space();
    const b = await space({ home: a.home });
    const serveCmd = `${node} site.mjs {port} hello`;
    const mine = await a.open({ serveCmd, title: "A private plan" });
    const refused = await failure(b.open({ serveCmd, title: "Hello page", port: mine.port }));
    expect(refused.exitCode).toBe(3);
    expect(refused.message).toBe(`Port ${mine.port} is in use by another server. Leave out --port: --start picks a free port for this site.`);
    expect(await (await fetch(`http://127.0.0.1:${mine.port}/`)).text()).toBe("hello");
  }, 60000);

  // Free on both loopback addresses, as the CLI checks, and not one Instafy keeps for itself.
  const freePort = () => unusedLoopbackPort({ avoid: reservedPreviewPorts({}) });

  it("close stops the site --start started, its whole process group, and says so", async () => {
    const s = await space();
    // On a port given by hand, too.
    const port = await freePort();
    const opened = await s.open({ serveCmd: `${node} site.mjs ${port} hello`, title: "Hello page", port });
    const pid = opened.startedPid!;
    expect(isAlive(pid)).toBe(true);
    const closed = await s.close(opened.previewId);
    expect(closed).toEqual({ ok: true, previewId: opened.previewId, siteStopped: true });
    await until("the site to stop", () => !isAlive(pid));
    expect(await answers(opened.port)).toBe(false);
    expect(s.requests).toContain(`POST /projects/${s.ws.projectId}/previews/${opened.previewId}/close`);
    expect(s.state().previews).toEqual([]);
  }, 60000);

  it("close never signals a recorded pid that now runs something else", async () => {
    const s = await space();
    const port = await freePort();
    const opened = await s.open({ serveCmd: `${node} site.mjs ${port} hello`, title: "Hello page", port });
    // The site exited and its pid went to an unrelated process.
    process.kill(-opened.startedPid!, "SIGKILL");
    const stranger = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => {
      try {
        process.kill(stranger.pid!, "SIGKILL");
      } catch {
        // gone
      }
    });
    const file = path.join(s.home, ".instafy", "cli-preview-state.json");
    const state = s.state();
    state.previews[0]!["startedPid"] = stranger.pid;
    fs.writeFileSync(file, JSON.stringify(state));
    const closed = await s.close(opened.previewId);
    expect(closed.siteStopped).toBe(false);
    expect(isAlive(stranger.pid!)).toBe(true);
  }, 60000);
});
