import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import kleur from "kleur";
import { findProjectManifest, resolveRatholeBinaryForCli, type ProjectManifest } from "./runtime.js";
import {
  resolveConfiguredControllerUrl,
  resolveControllerUrl as resolveDefaultControllerUrl,
  resolveUserAccessTokenWithSource,
  type AccessTokenSource,
} from "./config.js";
import { formatAuthRejectedError, formatAuthRequiredError } from "./errors.js";
import { fetchWithControllerAuth } from "./controller-fetch.js";
import {
  resolveRuntimeBoundControllerUrl,
  resolveRuntimeControllerCredential,
  type RuntimeControllerCredential,
} from "./runtime-controller-binding.js";

type TunnelResponse = {
  tunnelId: string;
  hostname: string;
  url?: string;
  credentials?: Record<string, unknown>;
};

export type TunnelCliOptions = {
  project?: string;
  controllerUrl?: string;
  controllerToken?: string;
  name?: string;
  rotate?: boolean;
  port?: number;
  cwd?: string;
  ratholeBin?: string;
};

export type TunnelStartOptions = TunnelCliOptions & {
  detach?: boolean;
  logFile?: string;
  json?: boolean;
};

export type TunnelListOptions = {
  json?: boolean;
  all?: boolean;
};

export type TunnelStopOptions = TunnelCliOptions & {
  tunnelId?: string;
  json?: boolean;
};

export type TunnelLogsOptions = {
  tunnelId?: string;
  lines?: number;
  follow?: boolean;
  json?: boolean;
};

type TunnelStateEntry = {
  tunnelId: string;
  projectId: string;
  hostname: string;
  url: string;
  localPort: number;
  controllerUrl: string;
  pid: number;
  logFile: string;
  workdir: string;
  startedAt: string;
  /** the rathole binary that was spawned; absent in entries from older CLIs */
  binary?: string;
};

type TunnelStateFile = {
  version: 1;
  tunnels: TunnelStateEntry[];
};

const INSTAFY_DIR = path.join(os.homedir(), ".instafy");
const TUNNEL_STATE_FILE = path.join(INSTAFY_DIR, "cli-tunnel-state.json");
const TUNNEL_LOG_DIR = path.join(INSTAFY_DIR, "cli-tunnel-logs");
const TUNNEL_WORKDIR_DIR = path.join(INSTAFY_DIR, "cli-tunnel-workdirs");

// Rathole is a persistent helper, so inheriting the CLI/model environment
// would retain controller, provider, and project credentials after the job
// that started it has finished. Keep only the process-launch basics it needs.
const RATHOLE_ENVIRONMENT_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "USER",
  "USERNAME",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_TIME",
  // Windows needs these to launch native executables and .cmd test helpers.
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
] as const;

export function buildRatholeEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  const sourceEntries = Object.entries(source);
  for (const key of RATHOLE_ENVIRONMENT_KEYS) {
    const value =
      source[key] ??
      sourceEntries.find(([candidate]) => candidate.toUpperCase() === key)?.[1];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return environment;
}

/** `raw` without trailing slashes. A loop, not a regex, so a long run of slashes stays linear. */
export function cleanUrl(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "/") end -= 1;
  return raw.slice(0, end);
}

function normalizeTunnelPurpose(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let normalized = "";
  for (const ch of trimmed) {
    if (normalized.length >= 48) break;
    const lower = ch.toLowerCase();
    if ((lower >= "a" && lower <= "z") || (lower >= "0" && lower <= "9") || lower === "_" || lower === "-") {
      normalized += lower;
    } else {
      normalized += "_";
    }
  }

  // Index loops, not anchored regexes, so trimming the underscores stays linear.
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "_") start += 1;
  while (end > start && normalized[end - 1] === "_") end -= 1;
  normalized = normalized.slice(start, end);
  return normalized ? normalized : null;
}

export function readEnv(key: string): string | undefined {
  const value = process.env[key];
  if (value && value.trim()) return value.trim();
  return undefined;
}

function resolveWorkingDir(opts: TunnelCliOptions): string {
  const value = opts.cwd?.trim() ?? "";
  return value.length > 0 ? value : process.cwd();
}

export function resolveProject(opts: TunnelCliOptions): string {
  const explicit =
    opts.project?.trim() ||
    readEnv("SPACE_ID") ||
    readEnv("CONTROLLER_SPACE_ID") ||
    null;
  if (explicit) {
    return explicit;
  }
  const manifest = findProjectManifest(resolveWorkingDir(opts)).manifest;
  if (manifest?.spaceId) {
    return manifest.spaceId;
  }
  throw new Error(
    "No space configured for this folder.\n\nNext:\n- instafy space init\n\nOr pass --space <uuid> / set SPACE_ID.",
  );
}

type TunnelAliasConfig = {
  name: string;
  purpose: string;
  manifestPath: string | null;
};

function writeProjectManifest(manifestPath: string, manifest: ProjectManifest) {
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
}

function resolveTunnelAlias(opts: TunnelCliOptions, projectId: string): TunnelAliasConfig {
  const name = normalizeTunnelPurpose(opts.name?.trim() ?? "") ?? "web";
  const rotate = Boolean(opts.rotate);

  const found = findProjectManifest(resolveWorkingDir(opts));
  const manifest = found.manifest;
  const manifestPath = found.path;
  const canPersist = Boolean(manifest && manifestPath && manifest.spaceId === projectId);

  if (!canPersist) {
    if (rotate) {
      throw new Error("`--rotate` requires a space manifest (.instafy/space.json) so Instafy can remember the new tunnel URL.");
    }
    return { name, purpose: name, manifestPath: null };
  }

  const tunnels = (manifest!.tunnels && typeof manifest!.tunnels === "object" ? manifest!.tunnels : {}) as NonNullable<
    ProjectManifest["tunnels"]
  >;
  const existing = tunnels[name];
  const existingPurpose = typeof existing?.purpose === "string" ? normalizeTunnelPurpose(existing.purpose) : null;

  const purpose = rotate || !existingPurpose ? `${name}_${randomUUID().slice(0, 8)}` : existingPurpose;
  const normalizedPurpose = normalizeTunnelPurpose(purpose) ?? `${name}_${randomUUID().slice(0, 8)}`;

  const now = new Date().toISOString();
  const nextEntry = {
    purpose: normalizedPurpose,
    hostname: rotate ? null : existing?.hostname ?? null,
    url: rotate ? null : existing?.url ?? null,
    createdAt: rotate ? now : existing?.createdAt ?? now,
    updatedAt: now,
  };

  const nextManifest: ProjectManifest = {
    ...manifest!,
    tunnels: {
      ...tunnels,
      [name]: nextEntry,
    },
  };
  writeProjectManifest(manifestPath!, nextManifest);

  return { name, purpose: normalizedPurpose, manifestPath: manifestPath! };
}

function persistTunnelAliasResult(config: TunnelAliasConfig, hostname: string, url: string) {
  if (!config.manifestPath) return;
  try {
    const raw = fs.readFileSync(config.manifestPath, "utf8");
    const parsed = JSON.parse(raw) as ProjectManifest;
    if (!parsed?.tunnels || typeof parsed.tunnels !== "object") {
      return;
    }
    const existing = parsed.tunnels[config.name];
    if (!existing || typeof existing !== "object") {
      return;
    }
    parsed.tunnels[config.name] = {
      ...existing,
      hostname,
      url,
      updatedAt: new Date().toISOString(),
    };
    writeProjectManifest(config.manifestPath, parsed);
  } catch {
    // ignore persistence failures (tunnel still works)
  }
}

export type ResolvedTunnelToken = {
  token: string;
  source: AccessTokenSource;
  profile: string | null;
  runtimeControllerUrl: string | null;
  runtimeKind?: RuntimeControllerCredential["kind"];
};

export function resolveTunnelControllerUrl(
  opts: TunnelCliOptions,
  auth: ResolvedTunnelToken,
): string {
  if (auth.runtimeControllerUrl) {
    return resolveRuntimeBoundControllerUrl(
      { controllerUrl: auth.runtimeControllerUrl },
      opts.controllerUrl,
    );
  }

  const explicit = opts.controllerUrl?.trim();
  if (explicit) {
    return explicit;
  }

  const envUrl =
    readEnv("INSTAFY_SERVER_URL") ||
    readEnv("INSTAFY_URL") ||
    null;
  if (envUrl) {
    return envUrl;
  }

  const manifestControllerUrl =
    findProjectManifest(resolveWorkingDir(opts)).manifest?.controllerUrl?.trim() ?? null;
  if (manifestControllerUrl) {
    return manifestControllerUrl;
  }

  return resolveConfiguredControllerUrl() ?? resolveDefaultControllerUrl();
}

export function resolveControllerToken(
  opts: TunnelCliOptions,
  retryCommand = "instafy tunnel start",
): ResolvedTunnelToken {
  const explicit = opts.controllerToken?.trim();
  if (explicit) {
    return { token: explicit, source: "explicit", profile: null, runtimeControllerUrl: null };
  }

  const runtimeCredential = resolveRuntimeControllerCredential();
  if (runtimeCredential) {
    return {
      token: runtimeCredential.token,
      source: "env",
      profile: null,
      runtimeControllerUrl: runtimeCredential.controllerUrl,
      runtimeKind: runtimeCredential.kind,
    };
  }

  const resolved = resolveUserAccessTokenWithSource();
  if (resolved.token) {
    return {
      token: resolved.token,
      source: resolved.source,
      profile: resolved.profile,
      runtimeControllerUrl: null,
    };
  }

  throw formatAuthRequiredError({
    retryCommand,
    advancedHint:
      "pass --access-token, or set INSTAFY_ACCESS_TOKEN / SUPABASE_ACCESS_TOKEN",
  });
}

function resolvePort(opts: TunnelCliOptions): number {
  const fromEnv =
    readEnv("WEBHOOK_LOCAL_PORT") ||
    readEnv("TUNNEL_LOCAL_PORT") ||
    undefined;
  const parsedEnv = fromEnv ? Number(fromEnv) : NaN;
  return opts.port ?? (Number.isFinite(parsedEnv) ? parsedEnv : 3000);
}

function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

function safePathSegment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return randomUUID();
  return trimmed.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function writeStateFile(state: TunnelStateFile) {
  ensureDir(INSTAFY_DIR);
  fs.writeFileSync(TUNNEL_STATE_FILE, JSON.stringify(state, null, 2), "utf8");
  try {
    fs.chmodSync(TUNNEL_STATE_FILE, 0o600);
  } catch {
    // ignore chmod failures (windows / unusual fs)
  }
}

function readStateFile(): TunnelStateFile {
  try {
    const raw = fs.readFileSync(TUNNEL_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as TunnelStateFile;
    if (!parsed || typeof parsed !== "object") return { version: 1, tunnels: [] };
    if (!Array.isArray(parsed.tunnels)) return { version: 1, tunnels: [] };
    return {
      version: 1,
      tunnels: parsed.tunnels.filter(Boolean),
    };
  } catch {
    return { version: 1, tunnels: [] };
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : null;
    // EPERM means the process exists but we don't have permission to signal it.
    return code === "EPERM";
  }
}

export async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isProcessAlive(pid);
}

/** The command line of a live process, or null when it is gone or cannot be read. */
export function readProcessCommandLine(pid: number): string | null {
  if (!isProcessAlive(pid)) return null;
  try {
    if (process.platform === "linux") {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return raw.split("\0").filter(Boolean).join(" ") || null;
    }
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}').CommandLine`,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, windowsHide: true },
      );
      return out.trim() || null;
    }
    const out = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(Math.trunc(pid))], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Whether `pid` is still the rathole client started with `configPath`. A recorded pid can belong to
 * another process after a restart or reboot, so nothing is reused or signalled unless this holds.
 * Fails closed: an unreadable command line counts as not ours.
 */
export function isRatholeClientFor(pid: number, configPath: string, binary?: string | null): boolean {
  if (!configPath) return false;
  const commandLine = readProcessCommandLine(pid);
  return commandLine !== null && commandLineIsRatholeClient(commandLine, configPath, binary);
}

function endsWithProgram(program: string, binary: string): boolean {
  if (program === binary) return true;
  if (!program.endsWith(binary)) return false;
  const before = program[program.length - binary.length - 1];
  return before === " " || before === "/" || before === "\\";
}

/**
 * Whether a command line is the rathole client spawned as `<binary> -c <configPath>`: the line ends with exactly that
 * `-c <configPath>` pair, and the program before it is `binary` (the one that was spawned) or a file whose name
 * contains "rathole". A process that only mentions the path (an editor, `tail`, `less -c`) does not match.
 */
export function commandLineIsRatholeClient(commandLine: string, configPath: string, binary?: string | null): boolean {
  if (!configPath) return false;
  // Windows quotes arguments that contain spaces; ps and /proc do not.
  const line = commandLine.split('"').join("").trim();
  const tail = ` -c ${configPath}`;
  if (!line.endsWith(tail)) return false;
  const program = line.slice(0, line.length - tail.length).trimEnd();
  if (!program) return false;
  if (binary && endsWithProgram(program, binary)) return true;
  const name = program.split(/[\\/]/).pop() ?? "";
  return name.toLowerCase().includes("rathole");
}

/**
 * Stops the rathole client started with `configPath` (and `binary`, when recorded): SIGTERM, then SIGKILL after 4 s.
 * Any other process is left alone.
 */
export async function stopRatholeClient(pid: number, configPath: string, binary?: string | null): Promise<void> {
  if (!isRatholeClientFor(pid, configPath, binary)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // ignore
  }
  if (await waitForProcessExit(pid, 4000)) return;
  if (!isRatholeClientFor(pid, configPath, binary)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
}

function upsertTunnelState(entry: TunnelStateEntry) {
  const state = readStateFile();
  const next = state.tunnels.filter((tunnel) => tunnel.tunnelId !== entry.tunnelId);
  next.unshift(entry);
  writeStateFile({ version: 1, tunnels: next });
}

function removeTunnelState(tunnelId: string): TunnelStateEntry | null {
  const state = readStateFile();
  const existing = state.tunnels.find((tunnel) => tunnel.tunnelId === tunnelId) ?? null;
  const next = state.tunnels.filter((tunnel) => tunnel.tunnelId !== tunnelId);
  writeStateFile({ version: 1, tunnels: next });
  return existing;
}

async function requestTunnel(
  controllerUrl: string,
  auth: { token: string; source: AccessTokenSource; profile: string | null },
  projectId: string,
  purpose: string | null,
  metadata: Record<string, unknown>,
): Promise<TunnelResponse> {
  const target = `${cleanUrl(controllerUrl)}/projects/${encodeURIComponent(projectId)}/tunnels/request`;
  const { response } = await fetchWithControllerAuth({
    url: target,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        runtimeId: readEnv("RUNTIME_ID"),
        runtimeLeaseId: readEnv("RUNTIME_LEASE_ID"),
        purpose: purpose ?? undefined,
        localPort: typeof metadata.localPort === "number" ? metadata.localPort : undefined,
        metadata,
      }),
    },
    accessToken: auth.token,
    tokenSource: auth.source,
    profile: auth.profile,
    cwd: process.cwd(),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 401 || response.status === 403) {
      throw formatAuthRejectedError({
        status: response.status,
        responseBody: text,
        retryCommand: "instafy tunnel start",
      });
    }
    throw new Error(`Tunnel request failed (${response.status} ${response.statusText}): ${text}`);
  }
  const body = (await response.json()) as Record<string, unknown>;
  const tunnelId =
    typeof body["tunnelId"] === "string"
      ? body["tunnelId"]
      : typeof body["tunnel_id"] === "string"
        ? body["tunnel_id"]
        : null;
  const hostname =
    typeof body["hostname"] === "string" ? body["hostname"] : null;
  if (!tunnelId || !hostname) {
    throw new Error("Tunnel response missing tunnelId/hostname");
  }
  return {
    tunnelId,
    hostname,
    url: typeof body["url"] === "string" ? (body["url"] as string) : undefined,
    credentials: (body["credentials"] ?? null) as Record<string, unknown> | undefined,
  };
}

async function revokeTunnel(
  controllerUrl: string,
  auth: { token: string; source: AccessTokenSource; profile: string | null },
  projectId: string,
  tunnelId: string,
) {
  const target = `${cleanUrl(controllerUrl)}/projects/${encodeURIComponent(projectId)}/tunnels/${encodeURIComponent(tunnelId)}/revoke`;
  const { response } = await fetchWithControllerAuth({
    url: target,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ metadata: { reason: "instafy-cli-tunnel:stop" } }),
    },
    accessToken: auth.token,
    tokenSource: auth.source,
    profile: auth.profile,
    cwd: process.cwd(),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 401 || response.status === 403) {
      throw formatAuthRejectedError({
        status: response.status,
        responseBody: text,
        retryCommand: `instafy tunnel stop ${tunnelId}`,
      });
    }
    throw new Error(`Tunnel revoke failed (${response.status} ${response.statusText}): ${text}`);
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

// The broker advertises its ingress as one host:port. A local broker advertises loopback, which
// inside a container (a runtime's shell) is the container itself, so the tunnel never connects.
// There, dial the Docker host instead. INSTAFY_TUNNEL_SERVER_HOST overrides the host anywhere.
export function resolveTunnelServerAddress(
  server: string,
  env: NodeJS.ProcessEnv = process.env,
  inContainer: boolean = fs.existsSync("/.dockerenv"),
): string {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(server.trim());
  if (!match) return server;
  const [, host, port] = match;
  const override = env["INSTAFY_TUNNEL_SERVER_HOST"]?.trim();
  if (override) return `${override}:${port}`;
  if (inContainer && LOOPBACK_HOSTS.has(host.toLowerCase())) return `host.docker.internal:${port}`;
  return server;
}

export function buildRatholeConfig(creds: Record<string, unknown>, port: number): string {
  const advertised = typeof creds["server"] === "string" ? (creds["server"] as string) : null;
  const server = advertised ? resolveTunnelServerAddress(advertised) : null;
  const token = typeof creds["token"] === "string" ? (creds["token"] as string) : null;
  const service =
    (typeof creds["service"] === "string" && (creds["service"] as string)) ||
    (typeof creds["serviceName"] === "string" && (creds["serviceName"] as string)) ||
    "runtime";
  const protocol =
    (typeof creds["protocol"] === "string" && (creds["protocol"] as string)) || "tcp";
  if (!server || !token) {
    throw new Error("Tunnel credentials missing server/token");
  }
  return (
    `[client]
remote_addr = "${server}"
default_token = "${token}"
heartbeat_timeout = 40
retry_interval = 1

[client.transport]
type = "tcp"

[client.transport.tcp]
nodelay = true
keepalive_secs = 20
keepalive_interval = 8

[client.services.${service}]
type = "${protocol}"
local_addr = "127.0.0.1:${port}"
`
  );
}

type TunnelSession = {
  url: string;
  hostname: string;
  tunnelId: string;
  close: () => Promise<void>;
};

export async function startTunnelSession(opts: TunnelCliOptions): Promise<TunnelSession> {
  const projectId = resolveProject(opts);
  const controllerToken = resolveControllerToken(opts);
  const controllerUrl = resolveTunnelControllerUrl(opts, controllerToken);
  const port = resolvePort(opts);
  const alias = resolveTunnelAlias(opts, projectId);
  let cleanedUp = false;

  if (opts.ratholeBin) {
    process.env.RATHOLE_BIN = opts.ratholeBin;
  }

  const rathole = await resolveRatholeBinaryForCli({
    env: process.env,
    version: process.env.RATHOLE_VERSION ?? null,
    cacheDir: process.env.RATHOLE_CACHE_DIR ?? null,
    logger: (message) => console.log(kleur.cyan(`[rathole] ${message}`)),
    warn: (message) => console.warn(kleur.yellow(message)),
  });
  if (!rathole) {
    throw new Error(
      "rathole is required to start a tunnel. Set RATHOLE_BIN or ensure it is on PATH.",
    );
  }

  const metadata = { localPort: port, source: "instafy-cli", tunnelName: alias.name };
  const grant = await requestTunnel(controllerUrl, controllerToken, projectId, alias.purpose, metadata);
  persistTunnelAliasResult(alias, grant.hostname, grant.url ?? `https://${grant.hostname}`);

  const creds =
    grant.credentials && typeof grant.credentials === "object"
      ? grant.credentials
      : {};
  const configBody = buildRatholeConfig(creds, port);
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "instafy-cli-tunnel-"));
  const configPath = path.join(workdir, "rathole.toml");
  fs.writeFileSync(configPath, configBody, { encoding: "utf8", mode: 0o600 });

  const child = spawn(rathole, ["-c", configPath], {
    stdio: "inherit",
    cwd: workdir,
    env: buildRatholeEnvironment(),
  });

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    child.kill("SIGTERM");
    await revokeTunnel(controllerUrl, controllerToken, projectId, grant.tunnelId);
    fs.rmSync(workdir, { recursive: true, force: true });
  };

  child.on("exit", () => {
    void cleanup().catch((error) => {
      console.warn(kleur.yellow(`Tunnel cleanup failed: ${String(error)}`));
    });
  });

  return {
    url: grant.url ?? `https://${grant.hostname}`,
    hostname: grant.hostname,
    tunnelId: grant.tunnelId,
    close: cleanup,
  };
}

export async function runTunnelCommand(opts: TunnelCliOptions, options?: { timeoutMs?: number }) {
  const session = await startTunnelSession(opts);
  console.log(
    kleur.green(`Tunnel ready: ${session.url} (tunnelId=${session.tunnelId})`),
  );

  const timeoutMs = options?.timeoutMs ?? null;

  await new Promise<void>((resolve) => {
    let timeout: NodeJS.Timeout | null = null;
    if (timeoutMs && timeoutMs > 0) {
      timeout = setTimeout(async () => {
        await session.close();
        resolve();
      }, timeoutMs);
    }
    const handle = async () => {
      await session.close();
      if (timeout) clearTimeout(timeout);
      resolve();
    };
    process.once("SIGINT", handle);
    process.once("SIGTERM", handle);
  });
}

// `exit` is null while the client runs; otherwise it says how the client ended, with its last logs.
export type DetachedRathole = { pid: number; exit: string | null; logTail: string };

// Starts rathole detached, appending its output to `logFile`, then gives it 250 ms to fail fast
// so the caller can report a bad config or broker instead of leaving a dead client behind.
export async function spawnRatholeDetached(params: {
  rathole: string;
  configPath: string;
  workdir: string;
  logFile: string;
}): Promise<DetachedRathole> {
  const logFd = fs.openSync(params.logFile, "a");
  const child = spawn(params.rathole, ["-c", params.configPath], {
    stdio: ["ignore", logFd, logFd],
    cwd: params.workdir,
    detached: true,
    env: buildRatholeEnvironment(),
  });
  fs.closeSync(logFd);

  let exitedEarly = false;
  let exitMessage = "";
  child.on("error", (error) => {
    exitedEarly = true;
    exitMessage = error.message;
  });
  child.on("exit", (code, signal) => {
    exitedEarly = true;
    exitMessage = code !== null ? `code ${code}` : `signal ${signal}`;
  });

  await new Promise((resolve) => setTimeout(resolve, 250));

  if (exitedEarly || !isProcessAlive(child.pid ?? -1)) {
    return { pid: -1, exit: exitMessage || "unknown", logTail: readLogTail(params.logFile) };
  }

  child.unref();
  return { pid: child.pid ?? -1, exit: null, logTail: "" };
}

export function readLogTail(logFile: string, lines = 20): string {
  try {
    const text = fs.readFileSync(logFile, "utf8");
    return text.split(/\r?\n/).filter(Boolean).slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export async function startTunnelDetached(opts: TunnelStartOptions): Promise<TunnelStateEntry> {
  const projectId = resolveProject(opts);
  const controllerToken = resolveControllerToken(opts);
  const controllerUrl = resolveTunnelControllerUrl(opts, controllerToken);
  const port = resolvePort(opts);
  const alias = resolveTunnelAlias(opts, projectId);

  if (opts.ratholeBin) {
    process.env.RATHOLE_BIN = opts.ratholeBin;
  }

  const rathole = await resolveRatholeBinaryForCli({
    env: process.env,
    version: process.env.RATHOLE_VERSION ?? null,
    cacheDir: process.env.RATHOLE_CACHE_DIR ?? null,
    logger: (message) => console.log(kleur.cyan(`[rathole] ${message}`)),
    warn: (message) => console.warn(kleur.yellow(message)),
  });
  if (!rathole) {
    throw new Error(
      "rathole is required to start a tunnel. Set RATHOLE_BIN or ensure it is on PATH.",
    );
  }

  const metadata = { localPort: port, source: "instafy-cli", tunnelName: alias.name };
  const grant = await requestTunnel(controllerUrl, controllerToken, projectId, alias.purpose, metadata);
  persistTunnelAliasResult(alias, grant.hostname, grant.url ?? `https://${grant.hostname}`);

  ensureDir(TUNNEL_WORKDIR_DIR);
  ensureDir(TUNNEL_LOG_DIR);
  const tunnelIdSafe = safePathSegment(grant.tunnelId);
  const workdir = path.join(TUNNEL_WORKDIR_DIR, tunnelIdSafe);
  ensureDir(workdir);

  const creds =
    grant.credentials && typeof grant.credentials === "object"
      ? grant.credentials
      : {};
  const configBody = buildRatholeConfig(creds, port);
  const configPath = path.join(workdir, "rathole.toml");
  fs.writeFileSync(configPath, configBody, { encoding: "utf8", mode: 0o600 });

  const logFile = opts.logFile?.trim()
    ? path.resolve(opts.logFile.trim())
    : path.join(TUNNEL_LOG_DIR, `tunnel-${tunnelIdSafe}.log`);

  const started = await spawnRatholeDetached({ rathole, configPath, workdir, logFile });
  if (started.exit !== null) {
    await revokeTunnel(controllerUrl, controllerToken, projectId, grant.tunnelId).catch(() => {});
    const suffix = started.logTail ? `\n\nLast logs:\n${started.logTail}` : "";
    throw new Error(`Tunnel process exited (${started.exit}).${suffix}`);
  }

  const entry: TunnelStateEntry = {
    tunnelId: grant.tunnelId,
    projectId,
    hostname: grant.hostname,
    url: grant.url ?? `https://${grant.hostname}`,
    localPort: port,
    controllerUrl: cleanUrl(controllerUrl),
    pid: started.pid,
    logFile,
    workdir,
    startedAt: new Date().toISOString(),
    binary: rathole,
  };

  upsertTunnelState(entry);
  return entry;
}

export function listTunnelSessions(options?: TunnelListOptions): TunnelStateEntry[] {
  const state = readStateFile();
  if (options?.all) {
    return state.tunnels;
  }
  return state.tunnels.filter((entry) => isProcessAlive(entry.pid));
}

export async function stopTunnelSession(opts: TunnelStopOptions): Promise<{ ok: boolean; tunnelId: string }> {
  const tunnelId = opts.tunnelId?.trim() ?? "";
  if (!tunnelId) {
    const active = listTunnelSessions({ all: false });
    if (active.length === 1) {
      return stopTunnelSession({ ...opts, tunnelId: active[0]?.tunnelId });
    }
    throw new Error("Tunnel id is required. Use `instafy tunnel list` to find it.");
  }

  const entry = removeTunnelState(tunnelId);
  if (!entry) {
    throw new Error(`Tunnel not found in local state: ${tunnelId}`);
  }

  await stopRatholeClient(entry.pid, path.join(entry.workdir, "rathole.toml"), entry.binary);

  const controllerToken = resolveControllerToken(opts, `instafy tunnel stop ${tunnelId}`);
  if (controllerToken.runtimeControllerUrl) {
    try {
      resolveRuntimeBoundControllerUrl(
        { controllerUrl: controllerToken.runtimeControllerUrl },
        entry.controllerUrl,
      );
    } catch (error) {
      upsertTunnelState({ ...entry, pid: -1 });
      throw error;
    }
  }
  try {
    await revokeTunnel(entry.controllerUrl, controllerToken, entry.projectId, entry.tunnelId);
  } catch (error) {
    // Keep a retryable local record when the controller rejects or cannot
    // receive the revoke. The local process is already stopped, so this entry
    // only appears with `tunnel list --all` until the user retries by id.
    upsertTunnelState({ ...entry, pid: -1 });
    throw error;
  }

  try {
    fs.rmSync(entry.workdir, { recursive: true, force: true });
  } catch {
    // ignore
  }

  return { ok: true, tunnelId: entry.tunnelId };
}

export function resolveTunnelLogFile(tunnelId?: string): TunnelStateEntry {
  const chosen = tunnelId?.trim() ?? "";
  const all = readStateFile().tunnels;
  if (chosen) {
    const entry = all.find((tunnel) => tunnel.tunnelId === chosen);
    if (!entry) {
      throw new Error(`Tunnel not found in local state: ${chosen}`);
    }
    return entry;
  }
  const active = all.filter((entry) => isProcessAlive(entry.pid));
  if (active.length === 1) {
    return active[0]!;
  }
  throw new Error("Tunnel id is required. Use `instafy tunnel list` to find it.");
}

export async function tailTunnelLogs(options: TunnelLogsOptions): Promise<void> {
  const entry = resolveTunnelLogFile(options.tunnelId);
  const logFile = entry.logFile;

  const lines = Number.isFinite(options.lines) ? (options.lines as number) : NaN;
  const lineCount = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : 200;
  const follow = Boolean(options.follow);

  if (options.json) {
    console.log(JSON.stringify({ tunnelId: entry.tunnelId, logFile, follow, lines: lineCount }, null, 2));
    return;
  }

  if (!follow) {
    const raw = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    const rows = raw.split(/\r?\n/);
    const tail = rows.slice(Math.max(0, rows.length - lineCount));
    console.log(tail.join("\n"));
    return;
  }

  // Follow mode: prefer system tail tools.
  const child =
    process.platform === "win32"
      ? spawn(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Get-Content -LiteralPath '${logFile.replace(/'/g, "''")}' -Tail ${lineCount} -Wait`,
          ],
          { stdio: "inherit" },
        )
      : spawn("tail", ["-n", String(lineCount), "-f", logFile], { stdio: "inherit" });
  const handleExit = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  };
  process.once("SIGINT", handleExit);
  process.once("SIGTERM", handleExit);
  await new Promise<void>((resolve) => child.on("exit", () => resolve()));
}
