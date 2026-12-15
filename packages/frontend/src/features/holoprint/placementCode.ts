import { MAX_MODEL_BYTES, modelFormat } from "../../ar/modelFile";
import { isArtifactPath } from "../../workspace/artifactPath";

export type Placement = { scalePermille: number; orientation: "upright" | "on-back" };
export type Scope = { projectId: string; originId: string; path: string; liveBlobOid: string };
export type Saved = { bytes: Uint8Array<ArrayBuffer>; revision: string };
export type PlacementCode = {
  version: 1;
  revision: string;
  placement: Placement;
  expiresAt: number;
  scopeHash: string;
  digest: string;
};

const lifetime = 15 * 60_000;
const oid = /^[0-9a-f]{40}$/;
const shortHash = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const maxCodeLength = 130;
const encoder = new TextEncoder();

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("This placement code is invalid, expired or for a different saved model.");
}

function fresh(expiresAt: number) {
  const now = Date.now();
  return Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + lifetime;
}

function scopeKey({ projectId, originId, path, liveBlobOid }: Scope) {
  check([projectId, originId, path].every(s => typeof s === "string" && s.length <= 4096 &&
    s.trim() && !s.includes("\0")) && typeof liveBlobOid === "string" && oid.test(liveBlobOid));
  // Select fields explicitly. The caller may also have printer, viewer or job state.
  return JSON.stringify([projectId, originId, path, liveBlobOid]);
}

async function hash(input: string | Uint8Array<ArrayBuffer>, length = 32) {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest, 0, length)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// A consistency check only. The receiver must independently authorize and
// load the saved revision. No path, URL, printer or decision travels in a code.
async function checksum(
  scope: Scope, { revision, bytes }: Saved, { scalePermille, orientation }: Placement, expiresAt: number,
) {
  check(typeof revision === "string" && oid.test(revision) && fresh(expiresAt));
  check(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= MAX_MODEL_BYTES);
  check(Number.isInteger(scalePermille) && scalePermille >= 100 && scalePermille <= 3000 &&
    (orientation === "upright" || orientation === "on-back"));
  const key = scopeKey(scope);
  const [scopeHash, modelHash] = await Promise.all([hash(key, 16), hash(bytes)]);
  const prefix = ["p1", revision, scalePermille + (orientation === "upright" ? "u" : "b"), expiresAt, scopeHash].join(".");
  // Bind the full scope as well as the short lookup hash to the exact file.
  const digest = await hash(JSON.stringify([prefix, key, modelHash]));
  check(fresh(expiresAt));
  return { prefix, scopeHash, digest };
}

export async function createPlacementCode(scope: Scope, saved: Saved, placement: Placement): Promise<string> {
  const { prefix, digest } = await checksum(scope, saved, placement, Date.now() + lifetime);
  return prefix + "." + digest;
}

export function parsePlacementCode(text: string): PlacementCode {
  check(typeof text === "string" && text.length <= maxCodeLength);
  const fields = text.split(".");
  const [version, revision, position, expiry, scopeHash, digest] = fields;
  check(fields.length === 6 && version === "p1" && oid.test(revision));
  const match = /^([1-9]\d{2,3})([ub])$/.exec(position);
  check(match && Number(match[1]) <= 3000);
  const expiresAt = Number(expiry);
  check(String(expiresAt) === expiry && fresh(expiresAt));
  // Canonical unpadded base64url. Unused low bits of the final character
  // must be zero for 16-byte and 32-byte hashes, respectively.
  check(shortHash.test(scopeHash) && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(digest));
  const placement: Placement = { scalePermille: Number(match[1]), orientation: match[2] === "u" ? "upright" : "on-back" };
  return Object.freeze({ version: 1, revision, placement: Object.freeze(placement), expiresAt, scopeHash, digest });
}

// Only the QR fragment carries this suffix. Match open tabs locally before
// reading a file. The receiver must still verify the live and saved bytes.
async function hintHash(
  text: string, { projectId, originId }: Pick<Scope, "projectId" | "originId">, conversationId: string, path: string,
) {
  check([projectId, originId, conversationId].every(id => typeof id === "string" && id.length > 0 &&
    id.length <= 4096 && id.trim() === id && !id.includes("\0")));
  check(typeof path === "string" && isArtifactPath(path) && modelFormat(path) === "glb");
  return hash(JSON.stringify(["placement-hint-v1", text, projectId, originId, conversationId, path]), 16);
}

export async function placementHint(
  text: string, scope: Pick<Scope, "projectId" | "originId" | "path">, conversationId: string,
): Promise<string> {
  const { expiresAt } = parsePlacementCode(text);
  const suffix = await hintHash(text, scope, conversationId, scope.path);
  check(fresh(expiresAt));
  return text + "." + suffix;
}

export async function matchPlacementHint(
  hint: string, scope: Pick<Scope, "projectId" | "originId">, conversationId: string, paths: readonly string[],
): Promise<{ path: string; text: string } | null> {
  if (typeof hint !== "string" || hint.length > maxCodeLength + 23 ||
      !Array.isArray(paths) || !paths.length || paths.length > 30 || new Set(paths).size !== paths.length) return null;
  const separator = hint.lastIndexOf(".");
  const suffix = hint.slice(separator + 1);
  if (!shortHash.test(suffix)) return null;
  try {
    const text = hint.slice(0, separator);
    const { expiresAt } = parsePlacementCode(text);
    const matches = await Promise.all(Array.from(paths, async path =>
      await hintHash(text, scope, conversationId, path) === suffix ? path : null));
    const found = matches.filter(path => path !== null);
    return found.length === 1 && fresh(expiresAt) ? { path: found[0], text } : null;
  } catch {
    return null;
  }
}

export async function matchesPlacementScope(scope: Scope, code: PlacementCode): Promise<boolean> {
  return code.version === 1 && await hash(scopeKey(scope), 16) === code.scopeHash && fresh(code.expiresAt);
}

export async function verifyPlacementCode(scope: Scope, saved: Saved, code: PlacementCode): Promise<void> {
  check(code.version === 1 && saved.revision === code.revision);
  const { scopeHash, digest } = await checksum(scope, saved, code.placement, code.expiresAt);
  check(scopeHash === code.scopeHash && digest === code.digest);
}
