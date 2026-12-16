// The operator owns the catalog and mounts the resulting objects read-only.
// Packages request a declared version. They cannot choose an origin or install path.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = "/usr/local/share/instafy-tools";

function declaredVersion(packRoot, name) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(name)) {
    throw new Error("Invalid skill tool name.");
  }
  const dir = packRoot instanceof URL ? fileURLToPath(packRoot) : packRoot;
  if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new Error("Expected an absolute pack directory.");
  const file = path.join(dir, ".instafy-pack.json");
  let manifest;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error(); // Same cap as the pack installer.
    manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("Cannot read the installed skill pack manifest.");
  }
  const version = manifest?.tools?.[name];
  if (manifest?.schema !== 1 || typeof version !== "string" || !/^[0-9][A-Za-z0-9._+-]{0,63}$/.test(version)) {
    throw new Error(`The installed skill pack must declare a version for ${name}.`);
  }
  return version;
}

async function request(line, signal) {
  const socket = net.createConnection({ path: path.join(ROOT, "request.sock"), signal });
  try {
    socket.write(line);
    let bytes = Buffer.alloc(0);
    for await (const chunk of socket) {
      if (bytes.length + chunk.length > 1024) break;
      bytes = Buffer.concat([bytes, chunk]);
      const end = bytes.indexOf(10);
      if (end < 0) continue;
      if (end === bytes.length - 1) return bytes.toString("utf8", 0, end);
      break;
    }
  } finally {
    socket.destroy();
  }
}

function parseReply(line) {
  let reply;
  try {
    reply = JSON.parse(line);
  } catch {
    return null;
  }
  if (!reply || typeof reply !== "object") return null;
  const { sha256, entry, cache, error } = reply;
  const count = Object.keys(reply).length;
  if (count === 1 && ["unavailable", "busy", "failed", "invalid"].includes(error)) return { error };
  if (
    count !== 3 ||
    typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
    !["hit", "miss", "joined"].includes(cache) ||
    typeof entry !== "string" || entry.length > 240 ||
    !entry.split("/").every((s) => /^[A-Za-z0-9._+-]+$/.test(s) && s !== "." && s !== "..")
  ) return null;
  return { sha256, entry, cache };
}

/** Call from the managed pack's entry point with its own directory, e.g. new URL("../", import.meta.url). */
export async function resolvePackTool(packRoot, name, { signal } = {}) {
  signal?.throwIfAborted();
  const version = declaredVersion(packRoot, name);
  const platform = `${process.platform}-${process.arch}`;
  const label = `${name} ${version} on ${platform}`;
  const timeout = AbortSignal.timeout(180_000);
  let reply;
  try {
    const wait = signal ? AbortSignal.any([signal, timeout]) : timeout;
    reply = parseReply(await request(`${name} ${version} ${platform}\n`, wait));
  } catch {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error(`Timed out preparing ${label}.`);
    throw new Error(`Skill tool service unavailable for ${label}.`);
  }
  if (!reply) throw new Error(`Invalid skill tool service reply for ${label}.`);
  if (reply.error) throw new Error(`Could not prepare ${label} (${reply.error}).`);

  const { sha256, entry, cache } = reply;
  const executable = path.join(ROOT, "objects", sha256, entry);
  try {
    const stat = fs.lstatSync(executable);
    if (!stat.isFile() || !stat.size || fs.realpathSync.native(executable) !== executable) throw new Error();
    fs.accessSync(executable, fs.constants.X_OK);
  } catch {
    throw new Error(`Missing or unsafe executable for ${label}.`);
  }
  return { executable, cache, version, sha256 };
}
