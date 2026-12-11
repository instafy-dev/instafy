import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

export function resolveRustBinaryLaunch({
  env = process.env,
  envKey,
  repoRoot,
  cargoArgs,
  label,
}) {
  const configured = typeof env?.[envKey] === "string" ? env[envKey].trim() : "";
  if (!configured) {
    return { command: "cargo", args: [...cargoArgs], source: "cargo" };
  }

  const binaryPath = path.isAbsolute(configured)
    ? path.normalize(configured)
    : path.resolve(repoRoot, configured);
  let stat;
  try {
    stat = fs.statSync(binaryPath);
    fs.accessSync(binaryPath, fs.constants.X_OK);
  } catch (error) {
    throw new Error(
      `${label} prebuilt binary from ${envKey} is not executable: ${binaryPath} (${error.message})`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(
      `${label} prebuilt binary from ${envKey} is not a regular file: ${binaryPath}`,
    );
  }

  return { command: binaryPath, args: [], source: "prebuilt" };
}

/**
 * Compiles a `cargo run` launch before it starts, so that the wait for the
 * service times only its start, not a first compile. A prebuilt binary has
 * nothing to compile. The options are those the service is spawned with: in the
 * same environment, Cargo does not compile again.
 */
export async function buildBeforeLaunch(launch, { label, logPath, ...spawnOptions }) {
  if (launch.source !== "cargo") return;
  console.log(
    `[runtime-dev] Building ${label} (logs → ${logPath}); a first build can take several minutes...`,
  );
  let reason;
  try {
    const build = spawn(launch.command, ["build", ...launch.args.slice(1)], spawnOptions);
    const [code, signal] = await once(build, "exit");
    if (code === 0) return;
    reason = signal ?? `exit code ${code}`;
  } catch (error) {
    reason = error.message;
  }
  throw new Error(`The ${label} did not build (${reason}). Check logs at: ${logPath}`);
}
