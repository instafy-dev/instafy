import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  parsePreviewPath,
  parsePreviewSummary,
  parsePreviewTitle,
  parseStudioOrigin,
  parseStudioOrigins,
  parseViewerHostSuffix,
} from "../src/preview.js";
import { sniffImage } from "../src/preview-thumbnail.js";
import { launchChromium, loadPlaywright, locateBrowserEngine } from "../src/site-check.js";
import { commandLineIsRatholeClient } from "../src/tunnel.js";
import { reservedPreviewPorts } from "../src/local-site.js";
import { ipv6LoopbackAvailable, listenAvoiding, listenOnIpv6LoopbackOnly, unusedLoopbackPort } from "./loopback-servers.mjs";

const hasIpv6 = await ipv6LoopbackAvailable();

type RequestCapture = {
  method: string;
  path: string;
  body: string;
  authorization?: string;
  // preview clients the CLI had recorded as running when the request arrived
  liveClients: number[];
  // when the CLI had recorded the preview as last pictured, when the request arrived
  pictureAt?: number;
};

const RUNTIME_ENV_KEYS = [
  "INSTAFY_ACCESS_TOKEN",
  "SUPABASE_ACCESS_TOKEN",
  "CONTROLLER_ACCESS_TOKEN",
  "RUNTIME_ACCESS_TOKEN",
  "RUNTIME_ID",
  "RUNTIME_LEASE_ID",
  "INSTAFY_CONVERSATION_ID",
  "CONVERSATION_ID",
  "CONTROLLER_BASE_URL",
  "INSTAFY_SERVER_URL",
  "INSTAFY_URL",
  "SPACE_ID",
  "CONTROLLER_SPACE_ID",
  "RATHOLE_BIN",
  "INSTAFY_PREVIEW_DENY_PORTS",
] as const;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A rathole stand-in that records its pid in `markerDir` and stays up. No `exec`, so its command
// line keeps `-c <config>` the way a real client's does.
function makeStubRathole() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-stub-rathole-"));
  const markerDir = path.join(dir, "pids");
  fs.mkdirSync(markerDir);
  const file = path.join(dir, "rathole");
  const body = `echo $$ > "${markerDir}/$$"\necho stub-rathole-started\nsleep 30\n`;
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}`, { mode: 0o755 });
  const pids = () => fs.readdirSync(markerDir).map(Number).filter((pid) => pid > 0);
  cleanups.push(() => {
    for (const pid of pids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { file, pids };
}

async function listen(server: http.Server): Promise<number> {
  // Never on a port `preview open` refuses (exit 3), which the operating system can pick.
  const port = await listenAvoiding(server, reservedPreviewPorts());
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return port;
}

async function startSite(status = 200, seen: string[] = []): Promise<number> {
  return listen(
    http.createServer((req, res) => {
      seen.push(req.url ?? "");
      res.statusCode = status;
      res.end("<h1 id=pv>ok</h1>");
    }),
  );
}

// An unrelated long-lived process, standing in for whatever reuses a recorded pid after a restart.
function startStranger(): number {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  cleanups.push(() => {
    try {
      process.kill(child.pid!, "SIGKILL");
    } catch {
      // already gone
    }
  });
  return child.pid!;
}

// Unrelated processes whose command lines mention a preview's config path: one names it as a plain argument, one runs
// a program that is not rathole with `-c <path>` (like `less -c`). Neither may ever be signalled or reused.
async function startPathMentioners(configPath: string): Promise<number[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-viewer-"));
  const viewer = path.join(dir, "viewer");
  fs.writeFileSync(viewer, "#!/usr/bin/env bash\nsleep 60\n", { mode: 0o755 });
  const children = [
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", configPath], { stdio: "ignore", detached: true }),
    spawn(viewer, ["-c", configPath], { stdio: "ignore", detached: true }),
  ];
  cleanups.push(() => {
    for (const child of children) {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // already gone
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Let both finish exec, so their command lines are their own when the CLI reads them.
  await new Promise((resolve) => setTimeout(resolve, 500));
  return children.map((child) => child.pid!);
}

function workdirOf(home: string, previewId: string): string {
  return path.join(home, ".instafy", "cli-preview-workdirs", previewId);
}

async function startMockController(options: {
  projectId: string;
  livePids?: () => number[];
  previewIds?: string[];
  rejectBearer?: { token: string; status: number; message: string };
  createStatus?: number;
  createBody?: unknown;
  listStatus?: number;
  listBody?: unknown;
  readyStatus?: number;
  readyBody?: unknown;
  viewerHostSuffix?: string;
  studioOrigin?: string;
  // An older controller sends no list.
  studioOrigins?: string[];
  // Replaces the credentials in the create response (null leaves them out).
  credentials?: Record<string, unknown> | null;
  // What PUT …/thumbnail answers (default 200).
  thumbnailStatus?: number;
  // When the CLI has recorded the preview as last pictured, read as each request arrives.
  pictureAt?: () => number | undefined;
  // The `page` of the ready answer: the chat the server holds for the page's folder. An older server says nothing.
  readyPage?: () => unknown;
}) {
  const captures: RequestCapture[] = [];
  let created = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      captures.push({
        method: req.method ?? "",
        path: req.url ?? "",
        body,
        authorization: req.headers.authorization,
        liveClients: options.livePids?.() ?? [],
        pictureAt: options.pictureAt?.(),
      });
      const base = `/projects/${options.projectId}/previews`;
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      const rejected = options.rejectBearer;
      if (rejected && req.headers.authorization === `Bearer ${rejected.token}`) {
        return json(rejected.status, { message: rejected.message });
      }
      if (req.method === "POST" && req.url === base) {
        if (options.createStatus) {
          json(options.createStatus, options.createBody ?? {});
          return;
        }
        const ids = options.previewIds ?? ["preview-1"];
        const previewId = ids[Math.min(created, ids.length - 1)];
        created += 1;
        const credentials =
          options.credentials === undefined
            ? { server: "127.0.0.1:7000", token: "dev-token", service: `svc_${previewId}` }
            : options.credentials;
        json(201, {
          previewId,
          status: "active",
          ...(credentials ? { credentials } : {}),
          ...(options.viewerHostSuffix !== undefined ? { viewerHostSuffix: options.viewerHostSuffix } : {}),
          ...(options.studioOrigin !== undefined ? { studioOrigin: options.studioOrigin } : {}),
          ...(options.studioOrigins !== undefined ? { studioOrigins: options.studioOrigins } : {}),
        });
        return;
      }
      if (req.method === "GET" && req.url === base) {
        if (options.listStatus) {
          json(options.listStatus, options.listBody ?? {});
          return;
        }
        json(200, [
          {
            previewId: "preview-1",
            title: "Site preview",
            port: 4173,
            path: "/",
            runtimeId: "runtime-1",
            status: "active",
            restartable: true,
            messageId: "message-1",
            createdAt: new Date().toISOString(),
          },
        ]);
        return;
      }
      if (req.method === "PUT" && req.url?.startsWith(base) && req.url.endsWith("/thumbnail")) {
        const status = options.thumbnailStatus ?? 200;
        json(status, status === 200 ? { version: "0123456789abcdef", width: 640, height: 400, capturedAt: new Date().toISOString() } : { message: "nope" });
        return;
      }
      const match = req.url?.match(/\/previews\/([^/]+)\/(ready|close)$/);
      if (req.method === "POST" && match && req.url?.startsWith(base)) {
        if (match[2] === "ready" && options.readyStatus) {
          json(options.readyStatus, options.readyBody ?? {});
        } else if (match[2] === "ready") {
          const page = options.readyPage?.();
          json(200, { messageId: `message-${match[1]}`, health: { listening: true, status: 200 }, ...(page === undefined ? {} : { page }) });
        } else {
          res.writeHead(204);
          res.end();
        }
        return;
      }
      // Like the controller for a route it does not have: 404 with an empty body.
      res.writeHead(404);
      res.end();
    });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, captures };
}

/** The folders that were in `workspace` as a turn began, as the runtime writes them down before a turn that may write
 *  files (`.instafy/pages/turn-folders.json`). */
function turnBeganWith(workspace: string, folders: string[]) {
  const dir = path.join(workspace, ".instafy", "pages");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "turn-folders.json"), JSON.stringify({ version: 1, folders, complete: true }));
}

async function readAll(stream: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-home-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

async function execCli(args: string[], home: string, env: Record<string, string> = {}, cwd?: string) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of RUNTIME_ENV_KEYS) delete childEnv[key];
  Object.assign(childEnv, env);
  const packageDir = new URL("../", import.meta.url).pathname;
  const child = spawn("node", [path.join(packageDir, "bin/instafy.js"), ...args], {
    env: childEnv,
    cwd: cwd ?? packageDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = readAll(child.stdout);
  const stderr = readAll(child.stderr);
  const [code] = (await once(child, "exit")) as [number | null];
  return { code, stdout: await stdout, stderr: await stderr };
}

// The card's picture is left out unless a test is about it (`thumbnail: true`), so no test depends on whether this
// machine has a browser.
function openArgs(params: { projectId: string; controllerUrl?: string; port: number; rathole?: string; path?: string; thumbnail?: boolean }) {
  return [
    "preview",
    "open",
    "--space",
    params.projectId,
    ...(params.controllerUrl ? ["--server-url", params.controllerUrl, "--access-token", "test-token"] : []),
    "--port",
    String(params.port),
    "--title",
    "Site preview",
    ...(params.rathole ? ["--rathole-bin", params.rathole] : []),
    ...(params.path ? ["--path", params.path] : []),
    ...(params.thumbnail ? [] : ["--no-thumbnail"]),
    "--json",
  ];
}

function writeState(home: string, previews: unknown[]) {
  fs.mkdirSync(path.join(home, ".instafy"), { recursive: true });
  fs.writeFileSync(path.join(home, ".instafy", "cli-preview-state.json"), JSON.stringify({ version: 1, previews }));
}

function readState(home: string): {
  previews: Array<{
    previewId: string; pid: number; localPort: number; workdir: string; hostSuffix?: string; studioOrigin?: string;
    studioOrigins?: string[]; siteDir?: string; pictureAt?: number; noThumbnail?: boolean;
  }>;
} {
  return JSON.parse(fs.readFileSync(path.join(home, ".instafy", "cli-preview-state.json"), "utf8"));
}

function liveRecordedClients(home: string): () => number[] {
  return () => {
    try {
      return readState(home).previews.map((entry) => entry.pid).filter(isAlive);
    } catch {
      return [];
    }
  };
}

describe("instafy preview", () => {
  it("keeps only a plain host[:port] as the viewer host suffix", () => {
    expect(parseViewerHostSuffix("preview.instafy.dev")).toBe("preview.instafy.dev");
    expect(parseViewerHostSuffix(" Preview.Localhost:8083 ")).toBe("preview.localhost:8083");
    for (const bad of [undefined, 42, "", "evil.example/path", "a..b", "*.preview.dev", "x:abc", "a b"]) {
      expect(parseViewerHostSuffix(bad), String(bad)).toBeUndefined();
    }
  });

  it("keeps only a bare http(s) origin as the Studio origin", () => {
    expect(parseStudioOrigin("https://instafy.dev")).toBe("https://instafy.dev");
    expect(parseStudioOrigin("http://localhost:5174/")).toBe("http://localhost:5174");
    for (const bad of [undefined, 42, "", "instafy.dev", "https://instafy.dev/studio", "https://a@instafy.dev", "javascript:alert(1)", "https://instafy.dev/?x=1"]) {
      expect(parseStudioOrigin(bad), String(bad)).toBeUndefined();
    }
    expect(parseStudioOrigins(["https://instafy.dev", "https://desktop.example/", "https://instafy.dev/studio", "app://localhost", 7]))
      .toEqual(["https://instafy.dev", "https://desktop.example"]);
    for (const bad of [undefined, null, "https://instafy.dev", {}]) {
      expect(parseStudioOrigins(bad), String(bad)).toEqual([]);
    }
  });

  it("accepts the same paths and titles as the server", () => {
    expect(parsePreviewPath("/app?x=1")).toBe("/app?x=1");
    expect(parsePreviewPath(" /site/ ")).toBe("/site/");
    expect(parsePreviewPath(undefined)).toBe("/");
    for (const bad of ["app", "//evil.example/", "/a b", "/a\\b", "/a#b", "/caf\u00e9", "/a\u0001", `/${"a".repeat(512)}`]) {
      expect(() => parsePreviewPath(bad), bad).toThrow(/Path must start with \//);
    }
    expect(parsePreviewTitle("  Site \t preview \n")).toBe("Site preview");
    expect(parsePreviewTitle("Caf\u00e9 \u{1F600}")).toBe("Caf\u00e9 \u{1F600}");
    for (const bad of ["Site\u0007", "Site\u007f", "Site\u0085"]) {
      expect(() => parsePreviewTitle(bad), JSON.stringify(bad)).toThrow(/control characters/);
    }
  });

  it("treats only `<rathole> -c <config>` as the preview's client", () => {
    const config = "/home/me/.instafy/cli-preview-workdirs/p 1/rathole.toml";
    expect(commandLineIsRatholeClient(`/usr/local/bin/rathole -c ${config}`, config)).toBe(true);
    expect(commandLineIsRatholeClient(`rathole -c ${config}`, config)).toBe(true);
    expect(commandLineIsRatholeClient(`"C:\\Tools\\rathole.exe" -c "${config}"`, config)).toBe(true);
    expect(commandLineIsRatholeClient(`bash /tmp/stub/rathole -c ${config}`, config)).toBe(true);
    // A binary under another name counts only when it is the one recorded as spawned.
    expect(commandLineIsRatholeClient(`/opt/rh -c ${config}`, config)).toBe(false);
    expect(commandLineIsRatholeClient(`/opt/rh -c ${config}`, config, "/opt/rh")).toBe(true);
    expect(commandLineIsRatholeClient(`/opt/xrh -c ${config}`, config, "rh")).toBe(false);
    for (const stranger of [
      `tail -f ${config}`,
      `less -c ${config}`,
      `vim ${config}`,
      `grep token ${config}`,
      `/usr/local/bin/rathole -c ${config}.bak`,
      `/usr/local/bin/rathole -c ${config} --extra`,
      `/usr/local/bin/rathole ${config}`,
      `-c ${config}`,
    ]) {
      expect(commandLineIsRatholeClient(stranger, config), stranger).toBe(false);
    }
    expect(commandLineIsRatholeClient(`rathole -c `, "")).toBe(false);
  });

  it("refuses a path or title the server would refuse before any request", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const home = makeHome();

    const badPath = await execCli(
      openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false", path: "/caf\u00e9" }),
      home,
    );
    expect(badPath.code).toBe(1);
    expect(badPath.stderr).toContain("printable ASCII");

    const args = openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false" });
    args[args.indexOf("--title") + 1] = "Site\u0007";
    const badTitle = await execCli(args, home);
    expect(badTitle.code).toBe(1);
    expect(badTitle.stderr).toContain("control characters");
    expect(controller.captures).toHaveLength(0);
  }, 30000);

  it("opens a path with a query string", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const seen: string[] = [];
    const sitePort = await startSite(200, seen);

    const result = await execCli(
      openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, path: "/app?x=1" }),
      makeHome(),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(seen).toEqual(["/app?x=1"]);
    expect(JSON.parse(controller.captures[0]!.body)).toMatchObject({ path: "/app?x=1" });
  }, 30000);

  it.skipIf(!hasIpv6)("says a site that answers only on [::1] is running and must bind 127.0.0.1", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const site = http.createServer((_req, res) => res.end("ok"));
    // On a port where nothing answers on 127.0.0.1, which the CLI tries first.
    const sitePort = await listenOnIpv6LoopbackOnly(site, { avoid: reservedPreviewPorts({}) });
    cleanups.push(() => new Promise<void>((resolve) => site.close(() => resolve())));

    const result = await execCli(
      openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false" }),
      makeHome(),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`answers only on [::1]:${sitePort}`);
    expect(result.stderr).toContain("do not start it again");
    expect(result.stderr).not.toContain("Start the site first");
    expect(controller.captures).toHaveLength(0);
  }, 30000);

  it("starts one client when two opens for the same port run at once", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, previewIds: ["preview-1", "preview-1"] });
    const sitePort = await startSite();
    const home = makeHome();
    const args = openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file });

    const [first, second] = await Promise.all([execCli(args, home), execCli(args, home)]);
    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);
    // The mock ready response does not wait for the stub script to write its marker.
    const recordedPid = readState(home).previews[0]?.pid;
    await expect.poll(
      () => rathole.pids().some((pid) => pid === recordedPid && isAlive(pid)),
      { timeout: 5_000 },
    ).toBe(true);
    const live = rathole.pids().filter(isAlive);
    expect(live).toHaveLength(1);
    expect(readState(home).previews.map((entry) => entry.pid)).toEqual(live);
    expect(fs.existsSync(path.join(home, ".instafy", "cli-preview-state.lock"))).toBe(false);
  }, 30000);

  it("exits 2 without calling the controller when nothing listens on the port", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const rathole = makeStubRathole();
    const port = await unusedLoopbackPort({ avoid: reservedPreviewPorts({}) });

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port, rathole: rathole.file }), makeHome());

    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain(`127.0.0.1:${port}`);
    expect(controller.captures).toHaveLength(0);
    expect(rathole.pids()).toHaveLength(0);
  }, 30000);

  it("exits 2 without telling the agent to start the site when a server takes the connection but has not answered", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const rathole = makeStubRathole();
    // a dev server still compiling its first request: it accepts and answers nothing within the probe's 5 s
    const hung = http.createServer(() => {});
    const port = await listenAvoiding(hung, reservedPreviewPorts());
    cleanups.push(() => {
      hung.closeAllConnections();
      return new Promise<void>((resolve) => hung.close(() => resolve()));
    });

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port, rathole: rathole.file }), makeHome());

    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain(`A server accepted the connection on port ${port}`);
    expect(result.stderr).toContain("still be starting or compiling");
    expect(result.stderr).not.toContain("Start the site first");
    expect(controller.captures).toHaveLength(0);
    expect(rathole.pids()).toHaveLength(0);
  }, 30000);

  it("exits 3 for a denied port, locally and from the server", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const rathole = makeStubRathole();
    const home = makeHome();
    const sitePort = await startSite();

    // The same local rules as `preview check`: out of range, Instafy's own, or listed in INSTAFY_PREVIEW_DENY_PORTS.
    for (const port of [80, 70000, 9222]) {
      const refused = await execCli(openArgs({ projectId, controllerUrl: controller.url, port, rathole: rathole.file }), home);
      expect(refused.code, refused.stderr).toBe(3);
    }
    const fromEnv = await execCli(
      openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }),
      home,
      { INSTAFY_PREVIEW_DENY_PORTS: `1234, ${sitePort}` },
    );
    expect(fromEnv.code, fromEnv.stderr).toBe(3);
    expect(controller.captures).toHaveLength(0);

    // The server decides as well.
    const strict = await startMockController({
      projectId,
      createStatus: 400,
      createBody: { message: "Port is not allowed", code: "port_not_allowed" },
    });
    const fromServer = await execCli(openArgs({ projectId, controllerUrl: strict.url, port: sitePort, rathole: rathole.file }), home);
    expect(fromServer.code, fromServer.stderr).toBe(3);
    expect(strict.captures.map((capture) => `${capture.method} ${capture.path}`)).toEqual([
      `POST /projects/${projectId}/previews`,
    ]);
    expect(rathole.pids()).toHaveLength(0);
  }, 30000);

  it("exits 2 and says so when the site answers with a server error", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite(502);

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false" }), makeHome());
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain("answered HTTP 502");
    expect(result.stderr).not.toContain("Nothing is answering");
    expect(controller.captures).toHaveLength(0);
  }, 30000);

  it("exits 5 with no client and no card when the server has previews off or no previews API", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const sitePort = await startSite();
    const home = makeHome();
    const off = await startMockController({
      projectId,
      createStatus: 503,
      createBody: { message: "previews are not configured", code: "previews_unavailable" },
    });
    // An older server: the previews routes do not exist (the mock answers 404 for any other route).
    const older = await startMockController({ projectId: randomUUID() });

    // No --rathole-bin and none on PATH: if rathole were resolved before the server is asked, the
    // CLI would start downloading it.
    const noRathole = {
      PATH: path.dirname(process.execPath),
      RATHOLE_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "instafy-rathole-cache-")),
      HTTPS_PROXY: "http://127.0.0.1:9",
      https_proxy: "http://127.0.0.1:9",
    };
    cleanups.push(() => fs.rmSync(noRathole.RATHOLE_CACHE_DIR, { recursive: true, force: true }));
    for (const controller of [off, older]) {
      const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort }), home, noRathole);
      expect(result.code, result.stderr).toBe(5);
      expect(result.stderr).not.toMatch(/rathole/i);
      expect(result.stderr).toContain("Previews are not available on this server");
      expect(controller.captures.map((capture) => `${capture.method} ${capture.path}`)).toEqual([
        `POST /projects/${projectId}/previews`,
      ]);
    }
    expect(rathole.pids()).toHaveLength(0);
    expect(fs.existsSync(path.join(home, ".instafy", "cli-preview-state.json"))).toBe(false);

    const listed = await execCli(
      ["preview", "list", "--space", projectId, "--server-url", older.url, "--access-token", "test-token", "--json"],
      home,
    );
    expect(listed.code, listed.stderr).toBe(5);
  }, 30000);

  it("keeps a 404 that carries the server's own error an ordinary failure", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const sitePort = await startSite();
    const home = makeHome();
    for (const createBody of [{ message: "runtime not found for project" }, { message: "Not found", code: "runtime_not_found" }]) {
      const missing = await startMockController({ projectId, createStatus: 404, createBody });
      const result = await execCli(openArgs({ projectId, controllerUrl: missing.url, port: sitePort, rathole: rathole.file }), home);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).not.toContain("Previews are not available");
      expect(result.stderr).toContain(createBody.message);
    }
    expect(rathole.pids()).toHaveLength(0);
  }, 30000);

  it("closes the preview on the server when its credentials are unusable", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, credentials: null });
    const sitePort = await startSite();
    const home = makeHome();

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), home);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("The preview was closed");
    expect(controller.captures.map((capture) => `${capture.method} ${capture.path}`)).toEqual([
      `POST /projects/${projectId}/previews`,
      `POST /projects/${projectId}/previews/preview-1/close`,
    ]);
    expect(rathole.pids()).toHaveLength(0);
  }, 30000);

  it("keeps a 503 that is not previews_unavailable an ordinary failure", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const sitePort = await startSite();
    const busy = await startMockController({
      projectId,
      createStatus: 503,
      createBody: { message: "Instafy is temporarily unavailable. Please retry." },
    });

    const result = await execCli(openArgs({ projectId, controllerUrl: busy.url, port: sitePort, rathole: rathole.file }), makeHome());
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("temporarily unavailable");
    expect(rathole.pids()).toHaveLength(0);
  }, 30000);

  it("stops the client and exits 5 when the server turns previews off before the card", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const home = makeHome();
    const controller = await startMockController({
      projectId,
      livePids: liveRecordedClients(home),
      readyStatus: 503,
      readyBody: { message: "previews are not configured", code: "previews_unavailable" },
    });
    const sitePort = await startSite();

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), home);
    expect(result.code, result.stderr).toBe(5);
    // The client was up when the card was asked for, and is gone now.
    const ready = controller.captures.find((capture) => capture.path.endsWith("/ready"));
    expect(ready?.liveClients).toHaveLength(1);
    expect(isAlive(ready!.liveClients[0]!)).toBe(false);
    expect(readState(home).previews).toEqual([]);
    // Its config, which holds the service token, is gone with it.
    expect(fs.existsSync(workdirOf(home, "preview-1"))).toBe(false);
  }, 30000);

  it("opens a preview, calls ready once the client is up, and prints no URL", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const home = makeHome();
    const controller = await startMockController({
      projectId,
      livePids: liveRecordedClients(home),
      viewerHostSuffix: "Preview.Localhost:8083",
      studioOrigin: "http://localhost:5174",
      studioOrigins: ["http://localhost:5174", "http://127.0.0.1:5174/"],
    });
    const sitePort = await startSite();

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), home);

    expect(result.code, result.stderr).toBe(0);
    // A tokenless local site (`instafy bind serve --preview`) accepts the capability host only on this exact domain,
    // which it reads from the state file: the preview id alone is not a secret.
    expect(readState(home).previews[0]!.hostSuffix).toBe("preview.localhost:8083");
    // ...and shows in, and takes messages from, only the Studio that frames it, at each origin it is opened at.
    expect(readState(home).previews[0]!.studioOrigin).toBe("http://localhost:5174");
    expect(readState(home).previews[0]!.studioOrigins).toEqual(["http://localhost:5174", "http://127.0.0.1:5174"]);
    const output = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(output).toEqual({
      previewId: "preview-1",
      title: "Site preview",
      port: sitePort,
      path: "/",
      status: "live",
      httpStatus: 200,
      messageId: "message-preview-1",
      // No start command could be read (this host has no /proc and the CLI runs outside a space).
      restartable: false,
      restartNote: expect.any(String),
      viewerHostSuffix: "preview.localhost:8083",
      thumbnail: "skipped",
      thumbnailReason: "--no-thumbnail",
    });
    expect(output).not.toHaveProperty("url");
    expect(result.stdout).not.toMatch(/https?:|"url"/i);
    expect(result.stderr).not.toMatch(/https?:\/\//);

    const paths = controller.captures.map((capture) => `${capture.method} ${capture.path}`);
    expect(paths).toEqual([
      `POST /projects/${projectId}/previews`,
      `POST /projects/${projectId}/previews/preview-1/ready`,
    ]);
    const create = JSON.parse(controller.captures[0]!.body) as Record<string, unknown>;
    expect(create).toMatchObject({ port: sitePort, path: "/", title: "Site preview", metadata: { source: "instafy-cli" } });
    expect(create).not.toHaveProperty("sharedLocation");
    expect(create).not.toHaveProperty("_instafyActiveJob");
    expect(controller.captures[0]!.liveClients).toHaveLength(0);
    expect(controller.captures[1]!.liveClients).toEqual([readState(home).previews[0]!.pid]);

    const config = fs.readFileSync(path.join(home, ".instafy", "cli-preview-workdirs", "preview-1", "rathole.toml"), "utf8");
    expect(config).toContain(`local_addr = "127.0.0.1:${sitePort}"`);
    expect(config).toContain("[client.services.svc_preview-1]");
  }, 30000);

  it("records --serve-cmd from the command line, run from the current directory, and refuses a shell line", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const home = makeHome();
    const controller = await startMockController({ projectId, livePids: liveRecordedClients(home) });
    const sitePort = await startSite();
    // The CLI runs from the package folder; make that the space's workspace.
    const workspace = { WORKSPACE_PROJECT_DIR: new URL("../", import.meta.url).pathname };

    const refused = await execCli(
      [...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), "--serve-cmd", "node serve.js | tee log"],
      home,
      workspace,
    );
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("not shell syntax");
    expect(controller.captures).toHaveLength(0);

    const result = await execCli(
      [...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), "--serve-cmd", "python3 -m http.server 8000"],
      home,
      workspace,
    );
    expect(result.code, result.stderr).toBe(0);
    const create = JSON.parse(controller.captures[0]!.body) as Record<string, unknown>;
    expect(create.serve).toEqual({ argv: ["python3", "-m", "http.server", "8000"], cwd: "." });
  }, 30000);

  it("closes the preview and exits 1 when the client dies at once", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    // An existing binary that exits 1 at once; a fresh stub script can take longer than 250 ms to
    // start while macOS scans it.
    const home = makeHome();
    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false" }), home);

    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("Preview tunnel exited (code 1). The preview was closed.");
    expect(fs.existsSync(workdirOf(home, "preview-1"))).toBe(false);
    const paths = controller.captures.map((capture) => `${capture.method} ${capture.path}`);
    expect(paths).toEqual([
      `POST /projects/${projectId}/previews`,
      `POST /projects/${projectId}/previews/preview-1/close`,
    ]);
  }, 30000);

  it("reuses the running client for the same preview and replaces a stale one on the port", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({
      projectId,
      previewIds: ["preview-1", "preview-1", "preview-2"],
    });
    const sitePort = await startSite();
    const home = makeHome();
    const args = openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file });

    const first = await execCli(args, home);
    expect(first.code, first.stderr).toBe(0);
    const firstPid = readState(home).previews[0]!.pid;
    expect(isAlive(firstPid)).toBe(true);

    const second = await execCli(args, home);
    expect(second.code, second.stderr).toBe(0);
    expect(readState(home).previews.map((entry) => entry.pid)).toEqual([firstPid]);

    const third = await execCli(args, home);
    expect(third.code, third.stderr).toBe(0);
    const state = readState(home).previews;
    expect(state.map((entry) => entry.previewId)).toEqual(["preview-2"]);
    expect(state[0]!.pid).not.toBe(firstPid);
    expect(isAlive(firstPid)).toBe(false);
    expect(isAlive(state[0]!.pid)).toBe(true);
    expect(fs.existsSync(workdirOf(home, "preview-1"))).toBe(false);
    expect(fs.existsSync(workdirOf(home, "preview-2"))).toBe(true);
    // The replaced preview is closed on the server, so its card does not outlive its tunnel.
    expect(controller.captures.map((capture) => `${capture.method} ${capture.path}`)).toContain(
      `POST /projects/${projectId}/previews/preview-1/close`,
    );
  }, 30000);

  it("never signals or reuses a recorded pid that is no longer its rathole client", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, previewIds: ["preview-1", "preview-1"] });
    const sitePort = await startSite();
    const home = makeHome();
    const args = openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file });

    // An older preview on the same port whose pid now belongs to an unrelated process.
    const stranger = startStranger();
    writeState(home, [
      {
        previewId: "preview-old",
        projectId,
        title: "Old",
        localPort: sitePort,
        path: "/",
        controllerUrl: controller.url,
        pid: stranger,
        logFile: path.join(home, "old.log"),
        workdir: path.join(home, ".instafy", "cli-preview-workdirs", "preview-old"),
        startedAt: new Date().toISOString(),
      },
    ]);
    const first = await execCli(args, home);
    expect(first.code, first.stderr).toBe(0);
    expect(isAlive(stranger)).toBe(true);
    expect(readState(home).previews.map((entry) => entry.previewId)).toEqual(["preview-1"]);
    expect(controller.captures.map((capture) => `${capture.method} ${capture.path}`)).toContain(
      `POST /projects/${projectId}/previews/preview-old/close`,
    );

    // This preview's own client is gone and its pid now belongs to an unrelated process, with
    // the config unchanged: a new client must start, and the stranger must live.
    const recorded = readState(home).previews[0]!;
    process.kill(recorded.pid, "SIGKILL");
    const stranger2 = startStranger();
    writeState(home, [{ ...recorded, pid: stranger2 }]);
    const second = await execCli(args, home);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stderr).not.toContain("Reusing");
    const after = readState(home).previews[0]!;
    expect(after.pid).not.toBe(stranger2);
    expect(isAlive(after.pid)).toBe(true);
    expect(isAlive(stranger2)).toBe(true);

    // close leaves an unrelated process alone too.
    writeState(home, [{ ...after, pid: stranger2 }]);
    const closed = await execCli(
      ["preview", "close", "preview-1", "--server-url", controller.url, "--access-token", "test-token", "--json"],
      home,
    );
    expect(closed.code, closed.stderr).toBe(0);
    expect(isAlive(stranger2)).toBe(true);
    process.kill(after.pid, "SIGKILL");
  }, 30000);

  it("opens a sub-path: probes it and sends it to the server", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const seen: string[] = [];
    const sitePort = await startSite(200, seen);

    const result = await execCli(
      openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, path: "/app/" }),
      makeHome(),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(seen).toEqual(["/app/"]);
    expect(JSON.parse(controller.captures[0]!.body)).toMatchObject({ path: "/app/" });
    expect(JSON.parse(result.stdout)).toMatchObject({ path: "/app/" });
  }, 30000);

  it("reports unknown status when the server does not report the site's health", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, readyStatus: 200, readyBody: { messageId: "m-1" } });
    const sitePort = await startSite();

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), makeHome());
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "unknown", httpStatus: null, messageId: "m-1" });
  }, 30000);

  it("reports the HTTP status the server's check got through the preview", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({
      projectId,
      readyStatus: 200,
      readyBody: { messageId: "m-1", health: { listening: true, status: 403 } },
    });
    const sitePort = await startSite();

    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), makeHome());
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "live", httpStatus: 403 });
  }, 30000);

  it("never signals a process that only mentions a preview's config path", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, previewIds: ["preview-1"] });
    const sitePort = await startSite();
    const home = makeHome();
    const oldEntry = (previewId: string, pid: number) => ({
      previewId,
      projectId,
      title: "Old",
      localPort: sitePort,
      path: "/",
      controllerUrl: controller.url,
      pid,
      logFile: path.join(home, `${previewId}.log`),
      workdir: workdirOf(home, previewId),
      startedAt: new Date().toISOString(),
    });
    const [mentionA] = await startPathMentioners(path.join(workdirOf(home, "preview-a"), "rathole.toml"));
    const [, mentionB] = await startPathMentioners(path.join(workdirOf(home, "preview-b"), "rathole.toml"));
    writeState(home, [oldEntry("preview-a", mentionA!), oldEntry("preview-b", mentionB!)]);

    const opened = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), home);
    expect(opened.code, opened.stderr).toBe(0);
    expect(isAlive(mentionA!)).toBe(true);
    expect(isAlive(mentionB!)).toBe(true);

    const recorded = readState(home).previews[0]!;
    const mentioners = await startPathMentioners(path.join(recorded.workdir, "rathole.toml"));
    for (const pid of mentioners) {
      writeState(home, [{ ...recorded, pid }]);
      const closed = await execCli(
        ["preview", "close", "preview-1", "--server-url", controller.url, "--access-token", "test-token", "--json"],
        home,
      );
      expect(closed.code, closed.stderr).toBe(0);
      expect(isAlive(pid)).toBe(true);
    }
    process.kill(recorded.pid, "SIGKILL");
  }, 30000);

  it("quotes the title in the retry command it suggests", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId, createStatus: 401, createBody: { message: "expired" } });
    const sitePort = await startSite();
    const args = openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false" });
    args[args.indexOf("--title") + 1] = `It's "new"`;

    const result = await execCli(args, makeHome());
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Your Instafy sign-in expired.");
    expect(result.stderr).toContain("Run: instafy login");
    expect(result.stderr).toContain(`--title 'It'\\''s "new"'`);
  }, 30000);

  it("leaves a working preview intact when access expires during a long turn, then closes it on the next turn", async () => {
    const projectId = randomUUID();
    const home = makeHome();
    const rathole = makeStubRathole();
    const rejected = { token: "", status: 401, message: "access token expired" };
    const controller = await startMockController({ projectId, rejectBearer: rejected });
    const job = {
      RUNTIME_ID: randomUUID(),
      RUNTIME_LEASE_ID: "lease-1",
      INSTAFY_CONVERSATION_ID: randomUUID(),
      CONTROLLER_BASE_URL: controller.url,
      CONTROLLER_ACCESS_TOKEN: "first-job",
      INSTAFY_ACCESS_TOKEN: "personal-token",
      RUNTIME_ACCESS_TOKEN: "machine-token",
      WORKSPACE_PROJECT_DIR: home,
    };
    fs.writeFileSync(path.join(home, "site.mjs"), `
      import http from "node:http";
      http.createServer((_, res) => res.end("Still here")).listen(Number(process.argv[2]), "127.0.0.1");
    `);
    const args = ["preview", "open", "--space", projectId, "--title", "Site", "--serve-cmd", "node site.mjs {port}",
      "--start", "--rathole-bin", rathole.file, "--no-thumbnail", "--json"];
    const opened = await execCli(args, home, job, home);
    expect(opened.code, opened.stderr).toBe(0);
    const { port, previewId, startedPid } = JSON.parse(opened.stdout);
    cleanups.push(() => {
      if (startedPid && isAlive(startedPid)) process.kill(-startedPid, "SIGKILL");
    });
    const before = readState(home);
    const close = ["preview", "close", previewId, "--json"];

    // The original job is still running but the controller now refuses its scoped token.
    rejected.token = job.CONTROLLER_ACCESS_TOKEN;
    controller.captures.length = 0;
    for (const command of [close, ["preview", "list", "--space", projectId]]) {
      const result = await execCli(command, home, job);
      expect(result.code).toBe(1);
      expect(isAlive(startedPid)).toBe(true);
      expect(result.stderr).toContain("preview access expired");
      expect(result.stderr).toContain("new turn");
      expect(result.stderr).not.toMatch(/sign in|sign-in expired|instafy login|first-job/i);
    }
    expect(controller.captures.map((r) => r.authorization)).toEqual(["Bearer first-job", "Bearer first-job"]);
    expect(readState(home)).toEqual(before);
    expect(isAlive(before.previews[0]!.pid)).toBe(true);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("Still here");

    const next = await execCli(close, home, { ...job, CONTROLLER_ACCESS_TOKEN: "second-job" });
    expect(next.code, next.stderr).toBe(0);
    expect(controller.captures.at(-1)?.authorization).toBe("Bearer second-job");
    expect(JSON.parse(next.stdout)).toMatchObject({ ok: true, siteStopped: true });
    expect(readState(home).previews).toEqual([]);
  }, 30000);

  it("stops at a denied preview lookup before trying to start a new site", async () => {
    const projectId = randomUUID();
    const home = makeHome();
    const controller = await startMockController({
      projectId,
      rejectBearer: { token: "job-token", status: 403, message: "access denied" },
    });
    const result = await execCli(
      ["preview", "open", "--space", projectId, "--title", "Site", "--serve-cmd", "node missing.mjs {port}", "--start"],
      home,
      {
        RUNTIME_ID: randomUUID(),
        INSTAFY_CONVERSATION_ID: randomUUID(),
        CONTROLLER_BASE_URL: controller.url,
        CONTROLLER_ACCESS_TOKEN: "job-token",
        WORKSPACE_PROJECT_DIR: home,
      },
      home,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("403");
    expect(result.stderr).not.toMatch(/expired|sign in|instafy login/i);
    expect(controller.captures.map((r) => r.method)).toEqual(["GET"]);
    expect(fs.existsSync(path.join(home, ".instafy", "agent", "logs"))).toBe(false);
  });

  it("sends the job token only to CONTROLLER_BASE_URL", async () => {
    const projectId = randomUUID();
    const runtimeId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const other = await startMockController({ projectId });
    const sitePort = await startSite();
    const home = makeHome();
    const jobEnv = {
      RUNTIME_ID: runtimeId,
      RUNTIME_LEASE_ID: "lease-1",
      INSTAFY_CONVERSATION_ID: randomUUID(),
      CONTROLLER_ACCESS_TOKEN: "active-job-token",
      RUNTIME_ACCESS_TOKEN: "runtime-machine-token",
      CONTROLLER_BASE_URL: controller.url,
    };

    const refused = await execCli(
      ["preview", "open", "--space", projectId, "--server-url", other.url, "--port", String(sitePort), "--title", "T", "--rathole-bin", rathole.file],
      home,
      jobEnv,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("CONTROLLER_BASE_URL");
    expect(other.captures).toHaveLength(0);
    expect(controller.captures).toHaveLength(0);

    const opened = await execCli(openArgs({ projectId, port: sitePort, rathole: rathole.file }), home, jobEnv);
    expect(opened.code, opened.stderr).toBe(0);
    expect(controller.captures.length).toBeGreaterThan(0);
    for (const capture of controller.captures) {
      expect(capture.authorization).toBe("Bearer active-job-token");
    }
    const create = JSON.parse(controller.captures[0]!.body) as Record<string, unknown>;
    expect(create).toMatchObject({ runtimeId, runtimeLeaseId: "lease-1" });
    expect(create.conversationId).toBeUndefined();
    expect(other.captures).toHaveLength(0);
  }, 30000);

  it("says where a stopped preview went when none is open", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId, listStatus: 200, listBody: [] });
    const home = makeHome();

    const listed = await execCli(
      ["preview", "list", "--space", projectId, "--server-url", controller.url, "--access-token", "test-token"],
      home,
    );
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain("No open previews.");
    expect(listed.stdout).toContain("its card reads Stopped, and Open on a restartable card starts the site again");
  }, 30000);

  it("lists previews from the server and closes one", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const home = makeHome();

    const opened = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), home);
    expect(opened.code, opened.stderr).toBe(0);
    const pid = readState(home).previews[0]!.pid;

    const listed = await execCli(
      ["preview", "list", "--space", projectId, "--server-url", controller.url, "--access-token", "test-token", "--json"],
      home,
    );
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      { previewId: "preview-1", title: "Site preview", port: 4173, path: "/", status: "active", restartable: true },
    ]);

    // The text form says the preview is open, not that its site answers, and where a stopped one went.
    const text = await execCli(
      ["preview", "list", "--space", projectId, "--server-url", controller.url, "--access-token", "test-token"],
      home,
    );
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain("preview-1 · Site preview · port=4173 · preview active · restartable");
    expect(text.stdout).toContain("it does not check whether a site answers");
    expect(text.stdout).toContain("A preview whose machine stopped or restarted is not listed");

    const closed = await execCli(
      ["preview", "close", "preview-1", "--server-url", controller.url, "--access-token", "test-token", "--json"],
      home,
    );
    expect(closed.code, closed.stderr).toBe(0);
    // The site was not started by `open --start`, so it is left running.
    expect(JSON.parse(closed.stdout)).toEqual({ ok: true, previewId: "preview-1", siteStopped: false });
    expect(isAlive(pid)).toBe(false);
    expect((await fetch(`http://127.0.0.1:${sitePort}/`)).status).toBe(200);
    expect(controller.captures.at(-1)).toMatchObject({
      method: "POST",
      path: `/projects/${projectId}/previews/preview-1/close`,
    });
    expect(readState(home).previews).toHaveLength(0);
  }, 30000);
});

/** A PNG header with its size: the CLI and the controller read pictures by their header, never their pixels. */
function pngOf(width: number, height: number): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

const thumbnailPuts = (captures: RequestCapture[]) =>
  captures.filter((capture) => capture.method === "PUT" && capture.path.endsWith("/thumbnail"));

describe("instafy preview: the card's summary and picture", () => {
  it("accepts a summary the server will accept, and refuses a bad one before any request", async () => {
    expect(parsePreviewSummary("  Trip ·\n 3 days  ")).toBe("Trip · 3 days");
    expect(parsePreviewSummary(undefined)).toBeUndefined();
    for (const bad of ["", "   ", "x".repeat(81), "bell\u0007", "flip\u202Eped"]) {
      expect(() => parsePreviewSummary(bad), JSON.stringify(bad)).toThrow(/--summary/);
    }
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const result = await execCli([...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: "/usr/bin/false" }), "--summary", "x".repeat(81)], makeHome());
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--summary must be 1 to 80 characters");
    expect(controller.captures).toHaveLength(0);
  }, 30000);

  it("sends --summary and the optional --shared-location hint with the preview", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const args = openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file });
    const result = await execCli([...args, "--summary", "Trip · 3 days · 14 places", "--shared-location"], makeHome());
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(controller.captures[0]!.body)).toMatchObject({ summary: "Trip · 3 days · 14 places", sharedLocation: true });
  }, 30000);

  it("--no-thumbnail uploads no picture, and --thumbnail <file> uploads the skill's own once the site is live", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const home = makeHome();

    const none = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), home);
    expect(none.code, none.stderr).toBe(0);
    expect(JSON.parse(none.stdout)).toMatchObject({ thumbnail: "skipped", thumbnailReason: "--no-thumbnail" });
    expect(thumbnailPuts(controller.captures)).toHaveLength(0);
    // Recorded with the preview: a check, or the end of a turn, puts no picture on its card either.
    expect(readState(home).previews[0]).toMatchObject({ noThumbnail: true });
    expect(readState(home).previews[0]).not.toHaveProperty("pictureAt");

    const file = path.join(home, "snapshot.png");
    fs.writeFileSync(file, pngOf(640, 400));
    const withFile = await execCli(
      [...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, thumbnail: true }), "--thumbnail", file],
      home,
    );
    expect(withFile.code, withFile.stderr).toBe(0);
    expect(JSON.parse(withFile.stdout)).toMatchObject({ status: "live", thumbnail: "uploaded" });
    // Opened again with a picture, the card takes pictures again.
    expect(readState(home).previews[0]).not.toHaveProperty("noThumbnail");
    const puts = thumbnailPuts(controller.captures);
    expect(puts.map((capture) => capture.path)).toEqual([`/projects/${projectId}/previews/preview-1/thumbnail`]);
    const body = JSON.parse(puts[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({ contentType: "image/png", source: "file" });
    expect(Buffer.from(String(body.image), "base64").equals(pngOf(640, 400))).toBe(true);
    expect(puts[0]!.authorization).toBe("Bearer test-token");

    // A file that is not a picture: the preview opens anyway, without one.
    const svg = path.join(home, "snapshot.svg");
    fs.writeFileSync(svg, "<svg xmlns='http://www.w3.org/2000/svg'/>");
    const notAPicture = await execCli(
      [...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, thumbnail: true }), "--thumbnail", svg],
      home,
    );
    expect(notAPicture.code, notAPicture.stderr).toBe(0);
    expect(JSON.parse(notAPicture.stdout)).toMatchObject({ thumbnail: "skipped", thumbnailReason: expect.stringMatching(/not a JPEG, PNG or WebP/) });
    expect(thumbnailPuts(controller.captures)).toHaveLength(1);
  }, 60000);

  // The runtime reads both when a turn ends: a turn that changed a file in the site's folder after the picture was
  // taken checks the site again, for a new picture.
  it("records the site's folder and when the card's picture was taken, only once it is up", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const home = makeHome();
    const sitePort = await startSite();
    // The CLI runs from the site's folder in a space's workspace of its own, which it writes its record of pages into.
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-space-"));
    cleanups.push(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
    const siteDir = path.join(workspaceDir, "instafy-cli");
    fs.mkdirSync(siteDir);
    const workspace = { WORKSPACE_PROJECT_DIR: workspaceDir };
    const file = path.join(home, "snapshot.png");
    fs.writeFileSync(file, pngOf(640, 400));
    const args = (controllerUrl: string) => [
      ...openArgs({ projectId, controllerUrl, port: sitePort, rathole: rathole.file, thumbnail: true }),
      "--thumbnail", file, "--serve-cmd", "python3 -m http.server 8000",
    ];

    const failing = await startMockController({ projectId, thumbnailStatus: 500 });
    const notUp = await execCli(args(failing.url), home, workspace, siteDir);
    expect(notUp.code, notUp.stderr).toBe(0);
    expect(JSON.parse(notUp.stdout)).toMatchObject({ thumbnail: "failed" });
    expect(readState(home).previews[0]).toMatchObject({ siteDir: "instafy-cli" });
    expect(readState(home).previews[0]).not.toHaveProperty("pictureAt");

    const controller = await startMockController({ projectId });
    const before = Date.now();
    const up = await execCli(args(controller.url), home, workspace, siteDir);
    expect(up.code, up.stderr).toBe(0);
    expect(JSON.parse(up.stdout)).toMatchObject({ thumbnail: "uploaded" });
    const entry = readState(home).previews[0]!;
    expect(entry).toMatchObject({ siteDir: "instafy-cli" });
    expect(entry.pictureAt).toBeGreaterThanOrEqual(before);
    expect(entry.pictureAt).toBeLessThanOrEqual(Date.now());
  }, 60000);

  // A turn that may write files is told the space's pages, each made in its own chat or in another: a new chat once
  // took another chat's comparison for its own and wrote over it. The chat that made a page is the one its card went to
  // (the job's own with a job token, which the server reads from the token; else --conversation), written down in the
  // space's record of its pages, with the space's files: a stopped space's next machine starts with a new home folder,
  // and an open from another chat there still finds the chat that made the page. A page written down with no chat (one
  // a wake found from before the record) is never claimed, and the workspace itself, the person's own site, is not
  // written down.
  //
  // The card's chat gets a folder the record does not hold only when the turn that opens it made the folder: the
  // runtime writes down the folders that were there as each turn begins. This server says nothing of the page, as one
  // from before it kept the record.
  it("writes down the chat that made the page in the space's folder, and keeps it on a new machine", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-space-"));
    cleanups.push(() => fs.rmSync(workspace, { recursive: true, force: true }));
    for (const folder of ["sites/compare", "sites/porto"]) fs.mkdirSync(path.join(workspace, folder), { recursive: true });
    const file = path.join(workspace, ".instafy", "pages", "pages.json");
    const pages = () => (JSON.parse(fs.readFileSync(file, "utf8")) as { pages: Array<Record<string, unknown>> }).pages;
    // as the turn began, only `sites` was there: this turn made both pages
    turnBeganWith(workspace, ["sites"]);
    const job = (conversation: string) => ({
      RUNTIME_ID: randomUUID(),
      RUNTIME_LEASE_ID: "lease-1",
      INSTAFY_CONVERSATION_ID: conversation,
      CONTROLLER_ACCESS_TOKEN: "active-job-token",
      CONTROLLER_BASE_URL: controller.url,
      WORKSPACE_PROJECT_DIR: workspace,
    });
    const serveCmd = ["--serve-cmd", "instafy bind serve . --port 8000 --preview"];
    const args = [...openArgs({ projectId, port: sitePort, rathole: rathole.file }), ...serveCmd];
    const compare = path.join(workspace, "sites", "compare");
    const [made, other, named] = [randomUUID(), randomUUID(), randomUUID()];

    // a job's card goes to the job's own chat, whatever --conversation says
    const home = makeHome();
    const first = await execCli([...args, "--conversation", named], home, job(made), compare);
    expect(first.code, first.stderr).toBe(0);
    expect(pages()).toEqual([
      expect.objectContaining({ folder: "sites/compare", title: "Site preview", conversationId: made, server: ["instafy", "bind"] }),
    ]);
    expect(fs.readFileSync(path.join(workspace, ".instafy", "pages", ".gitignore"), "utf8")).toBe("*\n");
    // the server is told the turn made the folder, so it can give the page to this chat
    const opened = controller.captures.filter((capture) => capture.method === "POST" && capture.path === `/projects/${projectId}/previews`);
    expect(JSON.parse(opened.at(-1)!.body)).toMatchObject({ serve: { cwd: "sites/compare" }, pageFolder: "new" });
    // the machine's own state never holds it
    expect(readState(home).previews[0]).toMatchObject({ siteDir: "sites/compare" });
    expect(readState(home).previews[0]).not.toHaveProperty("conversationId");

    // a new machine, with a new home folder: the same folder, opened from another chat, is still the page of the chat
    // that made it
    const again = await execCli(args, makeHome(), job(other), compare);
    expect(again.code, again.stderr).toBe(0);
    expect(pages()).toEqual([expect.objectContaining({ folder: "sites/compare", conversationId: made })]);

    // a page written down with no chat is never claimed by the chat that opens it
    fs.writeFileSync(file, JSON.stringify({ version: 1, pages: pages().map(({ conversationId: _made, ...page }) => page) }));
    const legacy = await execCli(args, makeHome(), job(other), compare);
    expect(legacy.code, legacy.stderr).toBe(0);
    expect(pages()).toHaveLength(1);
    expect(pages()[0]).not.toHaveProperty("conversationId");

    // another folder, opened with a member's token: the chat --conversation names, newest first
    const member = (cwd: string) =>
      execCli(
        [...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file }), ...serveCmd, "--conversation", named],
        makeHome(),
        { WORKSPACE_PROJECT_DIR: workspace },
        cwd,
      );
    const porto = await member(path.join(workspace, "sites", "porto"));
    expect(porto.code, porto.stderr).toBe(0);
    expect(pages().map((page) => [page.folder, page.conversationId])).toEqual([
      ["sites/porto", named],
      ["sites/compare", undefined],
    ]);
    // the workspace itself is the person's own site: not written down, and the server is told nothing of a page
    const own = await member(workspace);
    expect(own.code, own.stderr).toBe(0);
    expect(pages().map((page) => page.folder)).toEqual(["sites/porto", "sites/compare"]);
    const ownOpen = controller.captures.filter((capture) => capture.method === "POST" && capture.path === `/projects/${projectId}/previews`).at(-1)!;
    expect(JSON.parse(ownOpen.body)).not.toHaveProperty("pageFolder");
  }, 60000);

  // The record is outside every save, so a hosted space starts without it after a release, or once its idle checkout
  // is cloned again. The first chat to open a page's card then became its maker, and the chat that really made the
  // page had its edits put back. So with the record gone, a folder that was there before the opening turn began is
  // written down with no chat, whichever chat opens it: nothing here says who made it. So is any folder when no turn
  // wrote down what was there (a card opened outside a turn, an older runtime).
  it("gives a page whose record was lost to no chat when another chat opens it", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const sitePort = await startSite();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-space-"));
    cleanups.push(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const compare = path.join(workspace, "sites", "compare");
    fs.mkdirSync(compare, { recursive: true });
    const record = path.join(workspace, ".instafy", "pages");
    const pages = () => (JSON.parse(fs.readFileSync(path.join(record, "pages.json"), "utf8")) as { pages: Array<Record<string, unknown>> }).pages;
    const job = (conversation: string) => ({
      RUNTIME_ID: randomUUID(),
      RUNTIME_LEASE_ID: "lease-1",
      INSTAFY_CONVERSATION_ID: conversation,
      CONTROLLER_ACCESS_TOKEN: "active-job-token",
      CONTROLLER_BASE_URL: controller.url,
      WORKSPACE_PROJECT_DIR: workspace,
    });
    const args = [...openArgs({ projectId, port: sitePort, rathole: rathole.file }), "--serve-cmd", "instafy bind serve . --port 8000 --preview"];
    const lastOpen = () =>
      JSON.parse(controller.captures.filter((capture) => capture.method === "POST" && capture.path === `/projects/${projectId}/previews`).at(-1)!.body);
    const [made, other] = [randomUUID(), randomUUID()];

    // the chat that made the page opens its card, in the turn that made the folder
    turnBeganWith(workspace, ["sites"]);
    const first = await execCli(args, makeHome(), job(made), compare);
    expect(first.code, first.stderr).toBe(0);
    expect(pages()).toEqual([expect.objectContaining({ folder: "sites/compare", conversationId: made })]);

    // a release: the machine is replaced and the workspace cloned again, without the record. Another chat's turn
    // begins with the folder there, and a check that passes opens its card.
    fs.rmSync(record, { recursive: true, force: true });
    turnBeganWith(workspace, ["sites", "sites/compare"]);
    const flipped = await execCli(args, makeHome(), job(other), compare);
    expect(flipped.code, flipped.stderr).toBe(0);
    expect(pages()).toHaveLength(1);
    expect(pages()[0]).toMatchObject({ folder: "sites/compare", server: ["instafy", "bind"] });
    expect(pages()[0]).not.toHaveProperty("conversationId");
    expect(lastOpen()).toMatchObject({ pageFolder: "existing" });
    // and no later open claims it, not even the chat that made it
    const back = await execCli(args, makeHome(), job(made), compare);
    expect(back.code, back.stderr).toBe(0);
    expect(pages()[0]).not.toHaveProperty("conversationId");

    // no turn wrote down what was there, or its list is not whole: nothing says the folder is new
    for (const listed of [null, { version: 1, folders: [], complete: false }, { version: 1, folders: "sites" }]) {
      fs.rmSync(record, { recursive: true, force: true });
      if (listed) {
        fs.mkdirSync(record, { recursive: true });
        fs.writeFileSync(path.join(record, "turn-folders.json"), JSON.stringify(listed));
      }
      const unknown = await execCli(args, makeHome(), job(other), compare);
      expect(unknown.code, unknown.stderr).toBe(0);
      expect(pages()[0]).not.toHaveProperty("conversationId");
      expect(lastOpen()).toMatchObject({ pageFolder: "existing" });
    }

    // a folder two names deep or more is read by its first two names: one made inside a page that was there is not new
    const nested = path.join(compare, "v2");
    fs.mkdirSync(nested);
    fs.rmSync(record, { recursive: true, force: true });
    turnBeganWith(workspace, ["sites", "sites/compare"]);
    const inside = await execCli(args, makeHome(), job(other), nested);
    expect(inside.code, inside.stderr).toBe(0);
    expect(pages()[0]).toMatchObject({ folder: "sites/compare/v2" });
    expect(pages()[0]).not.toHaveProperty("conversationId");
  }, 90000);

  // The server keeps which chat made each page and says so when it posts a card: its word is what the record on this
  // machine holds, whatever the record held and whichever chat opens the card.
  it("writes a page down with the chat the server holds for it", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    let held: unknown;
    const controller = await startMockController({ projectId, readyPage: () => held });
    const sitePort = await startSite();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-space-"));
    cleanups.push(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const compare = path.join(workspace, "sites", "compare");
    fs.mkdirSync(compare, { recursive: true });
    const record = path.join(workspace, ".instafy", "pages");
    const pages = () => (JSON.parse(fs.readFileSync(path.join(record, "pages.json"), "utf8")) as { pages: Array<Record<string, unknown>> }).pages;
    const job = (conversation: string) => ({
      RUNTIME_ID: randomUUID(),
      RUNTIME_LEASE_ID: "lease-1",
      INSTAFY_CONVERSATION_ID: conversation,
      CONTROLLER_ACCESS_TOKEN: "active-job-token",
      CONTROLLER_BASE_URL: controller.url,
      WORKSPACE_PROJECT_DIR: workspace,
    });
    const args = [...openArgs({ projectId, port: sitePort, rathole: rathole.file }), "--serve-cmd", "instafy bind serve . --port 8000 --preview"];
    const [made, other] = [randomUUID(), randomUUID()];

    // the record on this machine is gone, and another chat opens the card: the page is still its maker's
    turnBeganWith(workspace, ["sites", "sites/compare"]);
    held = { folder: "sites/compare", conversationId: made };
    const kept = await execCli(args, makeHome(), job(other), compare);
    expect(kept.code, kept.stderr).toBe(0);
    expect(pages()).toEqual([expect.objectContaining({ folder: "sites/compare", conversationId: made })]);

    // the server holds the page for no chat: none is written down, even for a folder this turn made, and even where
    // the record here held one
    turnBeganWith(workspace, ["sites"]);
    held = { folder: "sites/compare", conversationId: null };
    const nobodys = await execCli(args, makeHome(), job(other), compare);
    expect(nobodys.code, nobodys.stderr).toBe(0);
    expect(pages()).toHaveLength(1);
    expect(pages()[0]).not.toHaveProperty("conversationId");
  }, 60000);

  it("a picture that cannot be uploaded leaves the exit code alone", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, thumbnailStatus: 500 });
    const sitePort = await startSite();
    const home = makeHome();
    const file = path.join(home, "snapshot.png");
    fs.writeFileSync(file, pngOf(640, 400));
    const result = await execCli(
      [...openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, thumbnail: true }), "--thumbnail", file],
      home,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "live", thumbnail: "failed", thumbnailReason: expect.stringMatching(/500/) });
  }, 30000);

  it("takes no picture of a site that is not live through the preview", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId, readyBody: { messageId: "m-1", health: { listening: false } }, readyStatus: 200 });
    const sitePort = await startSite();
    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, thumbnail: true }), makeHome());
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "not_responding", thumbnail: "skipped" });
    expect(thumbnailPuts(controller.captures)).toHaveLength(0);
  }, 30000);
});

// This checkout's Playwright, handed over as the runtime image hands over its trusted copy.
const checkoutEngine = locateBrowserEngine({ env: {}, globalRoots: [], workspace: true }).engine;
let browserOk = false;
if (checkoutEngine) {
  try {
    const { browser } = await launchChromium(loadPlaywright(checkoutEngine));
    await browser.close();
    browserOk = true;
  } catch {
    browserOk = false;
  }
}
const browserEnv = { INSTAFY_SHARED_BROWSER_PLAYWRIGHT_PATH: checkoutEngine?.playwright ?? "" };

async function startPage(): Promise<number> {
  return listen(
    http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Lisbon weekend</title><meta name="description" content="Trip · 3 days · 14 places">
<body style="margin:0;background:#e8f0e6;font:16px system-ui"><h1 style="padding:24px;background:#2a6;color:#fff">Lisbon weekend</h1><p>Three days.</p></body>`);
    }),
  );
}

describe.skipIf(!browserOk)("instafy preview: the card's picture, in a browser", () => {
  it("preview open uploads a thumbnail when live and a browser exists", async () => {
    const projectId = randomUUID();
    const rathole = makeStubRathole();
    const controller = await startMockController({ projectId });
    const sitePort = await startPage();
    // A busy test machine gets more than the default 15 s for the picture.
    const result = await execCli(openArgs({ projectId, controllerUrl: controller.url, port: sitePort, rathole: rathole.file, thumbnail: true }), makeHome(), {
      ...browserEnv,
      INSTAFY_PREVIEW_THUMBNAIL_BUDGET_MS: "120000",
    });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "live", thumbnail: "uploaded" });
    const puts = thumbnailPuts(controller.captures);
    expect(puts).toHaveLength(1);
    const body = JSON.parse(puts[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({ contentType: "image/jpeg", source: "capture", description: "Trip · 3 days · 14 places" });
    expect(sniffImage(Buffer.from(String(body.image), "base64"))).toEqual({ contentType: "image/jpeg", width: 640, height: 400 });
  }, 180000);

  it("check uploads for an open preview on its port, and for none other", async () => {
    const projectId = randomUUID();
    const home = makeHome();
    const controller = await startMockController({ projectId, pictureAt: () => readState(home).previews[0]?.pictureAt });
    const sitePort = await startPage();
    const otherPort = await startPage();
    writeState(home, [{
      previewId: "preview-1", projectId, title: "Lisbon weekend", localPort: sitePort, path: "/", controllerUrl: controller.url,
      pid: 999999, logFile: path.join(home, "log"), workdir: path.join(home, "wd"), startedAt: new Date().toISOString(),
    }]);
    const env = { ...browserEnv, INSTAFY_ACCESS_TOKEN: "test-token" };

    const before = Date.now();
    const checked = await execCli(["preview", "check", "--port", String(sitePort), "--json"], home, env);
    expect(checked.code, checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, thumbnail: "uploaded" });
    // When the picture was taken, for a turn that changes the site after it.
    expect(readState(home).previews[0]!.pictureAt).toBeGreaterThanOrEqual(before);
    const puts = thumbnailPuts(controller.captures);
    expect(puts.map((capture) => capture.path)).toEqual([`/projects/${projectId}/previews/preview-1/thumbnail`]);
    // A local test: the picture's time was recorded only once it was sent, so the runtime's own picture of the site
    // from before this one, still on its way, could not see it was older and was sent after it. It is recorded first.
    expect(puts[0]!.pictureAt).toBeGreaterThanOrEqual(before);
    expect(puts[0]!.pictureAt).toBe(readState(home).previews[0]!.pictureAt);
    const body = JSON.parse(puts[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({ contentType: "image/jpeg", source: "capture", description: "Trip · 3 days · 14 places" });
    expect(sniffImage(Buffer.from(String(body.image), "base64"))).toEqual({ contentType: "image/jpeg", width: 640, height: 400 });

    // No preview is open on this port: nothing is uploaded, and the report says nothing about a picture.
    const other = await execCli(["preview", "check", "--port", String(otherPort), "--json"], home, env);
    expect(other.code, other.stderr).toBe(0);
    expect(JSON.parse(other.stdout)).not.toHaveProperty("thumbnail");
    expect(thumbnailPuts(controller.captures)).toHaveLength(1);
  }, 240000);

  // The runtime takes a card's picture again after a turn's reply, when the turn's own credential no longer works: the
  // check keeps the picture for the runtime to send with its own, and needs no credential itself.
  it("check --picture-to keeps the card's picture beside the preview it is for, with no token, and sends nothing", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const sitePort = await startPage();
    const otherPort = await startPage();
    const home = makeHome();
    writeState(home, [{
      previewId: "preview-1", projectId, title: "Lisbon weekend", localPort: sitePort, path: "/", controllerUrl: controller.url,
      pid: 999999, logFile: path.join(home, "log"), workdir: path.join(home, "wd"), startedAt: new Date().toISOString(),
    }]);
    const folder = path.join(home, "picture");
    fs.mkdirSync(folder);
    const file = path.join(folder, "card.jpg");

    const before = Date.now();
    const saved = await execCli(["preview", "check", "--port", String(sitePort), "--desktop", "--picture-to", file, "--json"], home, browserEnv);
    expect(saved.code, saved.stderr).toBe(0);
    expect(JSON.parse(saved.stdout)).toMatchObject({ ok: true, thumbnail: "saved" });
    expect(thumbnailPuts(controller.captures)).toHaveLength(0);
    expect(sniffImage(fs.readFileSync(file))).toEqual({ contentType: "image/jpeg", width: 640, height: 400 });
    const beside = JSON.parse(fs.readFileSync(`${file}.json`, "utf8")) as Record<string, unknown>;
    expect(beside).toMatchObject({ previewId: "preview-1", description: "Trip · 3 days · 14 places" });
    expect(beside.takenAt).toBeGreaterThanOrEqual(before);
    // The picture counts as taken, for a turn that changes the site after it.
    expect(readState(home).previews[0]!.pictureAt).toBe(beside.takenAt);

    // A file that is there is never overwritten.
    const again = await execCli(["preview", "check", "--port", String(sitePort), "--desktop", "--picture-to", file, "--json"], home, browserEnv);
    expect(JSON.parse(again.stdout)).toMatchObject({ thumbnail: "failed" });
    // No preview is open on this port: nothing is kept, and the report says nothing about a picture.
    const otherFile = path.join(folder, "other.jpg");
    const other = await execCli(["preview", "check", "--port", String(otherPort), "--desktop", "--picture-to", otherFile, "--json"], home, browserEnv);
    expect(other.code, other.stderr).toBe(0);
    expect(JSON.parse(other.stdout)).not.toHaveProperty("thumbnail");
    expect(fs.existsSync(otherFile)).toBe(false);
    // The option is for the runtime: the check's help does not offer it.
    const help = await execCli(["preview", "check", "--help"], home, {});
    expect(help.stdout).not.toContain("--picture-to");
  }, 240000);

  // `--no-thumbnail` promises a card with no picture of the site, so a check of that preview (Octo's own, or the one
  // the runtime runs when a turn ends) takes none. A check that could not take a picture records nothing: the card
  // still shows the site as it was before the change, so the end of the turn checks the changed site again, and drops
  // that picture when it can take none either.
  it("check takes no picture for a preview opened with --no-thumbnail, and records nothing for a picture it could not take", async () => {
    const projectId = randomUUID();
    const controller = await startMockController({ projectId });
    const sitePort = await startPage();
    const blankPort = await listen(
      http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>Nothing yet</title><body style="margin:0;background:#fff"></body>`);
      }),
    );
    const home = makeHome();
    const entry = (previewId: string, localPort: number, extra: Record<string, unknown> = {}) => ({
      previewId, projectId, title: "Lisbon weekend", localPort, path: "/", controllerUrl: controller.url,
      pid: 999999, logFile: path.join(home, "log"), workdir: path.join(home, "wd"), startedAt: new Date().toISOString(), ...extra,
    });
    // The card's picture is of the site from before the change.
    const pictured = Date.now() - 60_000;
    writeState(home, [entry("preview-1", sitePort, { noThumbnail: true }), entry("preview-2", blankPort, { pictureAt: pictured })]);
    const env = { ...browserEnv, INSTAFY_ACCESS_TOKEN: "test-token" };

    const none = await execCli(["preview", "check", "--port", String(sitePort), "--json"], home, env);
    expect(none.code, none.stderr).toBe(0);
    expect(JSON.parse(none.stdout)).not.toHaveProperty("thumbnail");
    expect(thumbnailPuts(controller.captures)).toHaveLength(0);
    expect(readState(home).previews[0]).not.toHaveProperty("pictureAt");

    const blank = await execCli(["preview", "check", "--port", String(blankPort), "--desktop", "--json"], home, env);
    expect(JSON.parse(blank.stdout)).toMatchObject({ thumbnail: "skipped", thumbnailReason: "the page looked blank" });
    expect(thumbnailPuts(controller.captures)).toHaveLength(0);
    expect(readState(home).previews[1]!.pictureAt).toBe(pictured);
    // Nor does the check the runtime runs when a turn ends, which keeps the picture for it to send.
    const file = path.join(home, "card.jpg");
    const kept = await execCli(["preview", "check", "--port", String(blankPort), "--desktop", "--picture-to", file, "--json"], home, browserEnv);
    expect(JSON.parse(kept.stdout)).toMatchObject({ thumbnail: "skipped", thumbnailReason: "the page looked blank" });
    expect(fs.existsSync(file)).toBe(false);
    expect(readState(home).previews[1]!.pictureAt).toBe(pictured);
  }, 240000);
});
