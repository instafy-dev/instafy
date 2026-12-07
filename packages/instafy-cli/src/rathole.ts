import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// The rathole line the tunnel brokers (packages/tunnel-broker/Dockerfile), the runtime image
// (docker/runtime/Dockerfile) and Desktop (packages/desktop-runtime-agent/src/rathole.ts) run,
// not whatever upstream released last: Desktop's copy records that newer client builds broke
// self-hosted tunnel handshakes. A RATHOLE_VERSION that is set but empty names no version, so
// it is this one too; `latest` has to be asked for.
const DEFAULT_VERSION = process.env.RATHOLE_VERSION?.trim() || "v0.5.0";
const DEFAULT_CACHE_DIR =
  process.env.RATHOLE_CACHE_DIR ?? path.join(os.homedir(), ".instafy", "rathole");

interface EnsureOptions {
  version?: string;
  cacheDir?: string;
  logger?: (message: string) => void;
  fetchImpl?: typeof fetch;
}

interface InstallPlan {
  assetName: string;
  binaryName: string;
}

export async function ensureRatholeBinary(options: EnsureOptions = {}): Promise<string> {
  const logger = options.logger ?? (() => {});
  const versionInput = options.version?.trim() || DEFAULT_VERSION;
  const cacheRoot = path.resolve(options.cacheDir ?? DEFAULT_CACHE_DIR);

  const plan = resolveInstallPlan();
  const tag = normalizeGithubTag(versionInput);
  const targetDir = path.join(cacheRoot, tag, plan.assetName.replace(/\.zip$/i, ""));
  const binaryPath = path.join(targetDir, plan.binaryName);

  try {
    await fs.promises.access(binaryPath, fs.constants.X_OK);
    return binaryPath;
  } catch {
    // continue and attempt download
  }

  await fs.promises.mkdir(targetDir, { recursive: true });

  const downloadUrl = buildDownloadUrl(plan.assetName, tag);
  logger(`Downloading rathole (${plan.assetName}) from ${downloadUrl}`);
  const tempFile = path.join(targetDir, `${plan.assetName}.${Date.now()}.download`);

  try {
    await downloadFile(downloadUrl, tempFile, options.fetchImpl);
    await extractZip(tempFile, targetDir);
  } finally {
    await safeUnlink(tempFile);
  }

  if (!(await fileExists(binaryPath))) {
    throw new Error(`rathole binary missing after extraction (${binaryPath})`);
  }

  if (process.platform !== "win32") {
    await fs.promises.chmod(binaryPath, 0o755);
  }

  logger(`rathole ready at ${binaryPath}`);
  return binaryPath;
}

function resolveInstallPlan(): InstallPlan {
  const arch = process.arch;
  const platform = process.platform;

  if (platform === "darwin") {
    // Upstream publishes no arm64 build for the Mac: Apple silicon runs the Intel one.
    if (arch === "arm64" || arch === "x64") {
      return {
        assetName: "rathole-x86_64-apple-darwin.zip",
        binaryName: "rathole",
      };
    }
    throw new Error(
      `Unsupported platform ${platform}/${arch} for prebuilt rathole; set RATHOLE_BIN or install via cargo.`,
    );
  }

  if (platform === "linux") {
    if (arch === "arm64") {
      return {
        assetName: "rathole-aarch64-unknown-linux-musl.zip",
        binaryName: "rathole",
      };
    }
    if (arch === "x64") {
      return {
        assetName: "rathole-x86_64-unknown-linux-gnu.zip",
        binaryName: "rathole",
      };
    }
    throw new Error(`Unsupported platform ${platform}/${arch}. Set RATHOLE_BIN to a valid executable.`);
  }

  if (platform === "win32") {
    if (arch !== "x64") {
      throw new Error(`Unsupported platform ${platform}/${arch}. Set RATHOLE_BIN to a valid executable.`);
    }
    return {
      assetName: "rathole-x86_64-pc-windows-msvc.zip",
      binaryName: "rathole.exe",
    };
  }

  throw new Error(`Unsupported platform ${platform}/${arch}. Set RATHOLE_BIN to a valid executable.`);
}

function normalizeGithubTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "latest") {
    return "latest";
  }
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

// The project's own address, as the runtime image uses it. It moved there from rapiz1/rathole,
// and the old address answers only for as long as nothing else takes that name.
function buildDownloadUrl(assetName: string, tag: string): string {
  const base =
    tag === "latest"
      ? "https://github.com/rathole-org/rathole/releases/latest/download"
      : `https://github.com/rathole-org/rathole/releases/download/${tag}`;
  return `${base}/${assetName}`;
}

async function downloadFile(url: string, destination: string, fetchImpl?: typeof fetch) {
  const fetcher = fetchImpl ?? fetch;
  const response = await fetcher(url);
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => "");
    throw new Error(`failed to download rathole (${response.status}): ${text}`);
  }
  const nodeStream =
    typeof Readable.fromWeb === "function"
      ? Readable.fromWeb(response.body as unknown as ReadableStream)
      : (response.body as unknown as Readable);
  await pipeline(nodeStream, fs.createWriteStream(destination));
}

async function extractZip(archivePath: string, targetDir: string): Promise<void> {
  const cmd = process.platform === "win32" ? "powershell.exe" : "unzip";
  const args =
    process.platform === "win32"
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${escapePowershellString(archivePath)}' -DestinationPath '${escapePowershellString(
            targetDir,
          )}' -Force`,
        ]
      : ["-o", archivePath, "-d", targetDir];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited with code ${code ?? -1}`));
      }
    });
  });
}

function escapePowershellString(value: string): string {
  return value.replace(/'/g, "''");
}

async function fileExists(candidate: string): Promise<boolean> {
  try {
    await fs.promises.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // ignore
  }
}
