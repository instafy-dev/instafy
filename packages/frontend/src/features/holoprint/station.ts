import { MAX_MODEL_BYTES } from "../../ar/modelFile";
import { LOCAL_PROVIDER_HOST_BASE_URL, localProviderHostJsonRequest } from "../../capabilities/localProviderHostClient";
import { gitBlobOid } from "../../utils/gitBlobOid";

export const profile = Object.freeze({
  profile: "fff-pla-dry-run-v1", bedMm: Object.freeze([250, 210, 220] as const),
  edgeClearanceMm: 5, nozzleMicrons: 400, filamentMicrons: 1750, material: "PLA",
} as const);
export type Printer = { id: string } & typeof profile;
export type Settings = {
  scalePermille: number; orientation: "upright" | "on-back"; layerMicrons: 150 | 200;
  infillPercent: 15 | 25; supports: boolean; quantity: 1;
};
export type ReviewSource = {
  projectId: string; originId: string; path: string; revision: string; blobOid: string; sha256: string;
};
export type Plan = { source: ReviewSource; printer: Printer; settings: Settings };

const states = [
  "preparing", "awaiting_approval", "approved", "completed", "cancelled",
  "rejected", "expired", "invalidated", "failed",
] as const;
type Identity = { jobId: string; dryRun: true; expiresAt: number };
type Manifest = Identity & Plan & {
  version: 1;
  mesh: { sizeMm: [number, number, number]; triangles: number; components: 1; volumeMm3: number; stlSha256: string };
  slice: {
    engine: "PrusaSlicer 2.9.2"; profileSha256: string; sha256: string; bytes: number;
    layers: number; estimatedGrams: number; estimatedTime: string;
  };
};
export type Receipt = Identity & {
  state: typeof states[number]; digest?: string; manifest?: Manifest; error?: string;
};

const provider = "holoprint";
const profileUri = "instafy://holoprint/profile";
const tools = ["prepare", "status", "cancel", "finish"] as const;
type Tool = typeof tools[number];
const toolName = (tool: Tool) => `instafy.holoprint.${tool}`;
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value);
const identifier = (value: unknown) => matches(value, /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/);
const job = (value: unknown) => matches(value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const gitId = (value: unknown) => matches(value, /^[0-9a-f]{40}$/);
const hash = (value: unknown) => matches(value, /^[0-9a-f]{64}$/);
const positive = (value: number) => Number.isFinite(value) && value > 0;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Could not verify this Holoprint dry run. Check the station and prepare again.");
}

function exact(value: unknown, keys: string[]) {
  check(record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

// Compare the known fields independently of the caller's object insertion order.
// The digest, in contrast, is over the exact manifest order sent by the station.
function sameFields(actual: unknown, expected: object) {
  check(record(actual));
  exact(actual, Object.keys(expected));
  for (const [key, value] of Object.entries(expected)) {
    check(Array.isArray(value) ? JSON.stringify(value) === JSON.stringify(actual[key]) : value === actual[key]);
  }
}

function validatePrinter(printer: unknown): asserts printer is Printer {
  check(record(printer) && identifier(printer.id));
  sameFields(printer, { id: printer.id, ...profile });
}

function validatePlan({ printer, source, settings }: Plan) {
  validatePrinter(printer);
  exact(source, ["projectId", "originId", "path", "revision", "blobOid", "sha256"]);
  check(identifier(source.projectId) && identifier(source.originId) &&
    gitId(source.revision) && gitId(source.blobOid) && hash(source.sha256) &&
    typeof source.path === "string" && source.path.length <= 384 &&
    /^[\p{L}\p{N}\p{M} _.()'/-]+\.glb$/iu.test(source.path) &&
    source.path.split("/").every(p => p && p !== "." && p !== ".." && p.trim() === p));
  exact(settings, ["scalePermille", "orientation", "layerMicrons", "infillPercent", "supports", "quantity"]);
  check(Number.isInteger(settings.scalePermille) && settings.scalePermille >= 100 && settings.scalePermille <= 3000 &&
    ["upright", "on-back"].includes(settings.orientation) && [150, 200].includes(settings.layerMicrons) &&
    [15, 25].includes(settings.infillPercent) && typeof settings.supports === "boolean" && settings.quantity === 1);
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    throw new Error("Holoprint requires a secure Studio connection with Web Crypto.");
  }
}

class StationUnavailable extends Error {}

// Use the local provider client with explicit redirect handling. A redirected
// POST must never send a model to a second host. No cookies or workspace URLs.
async function exchange(path: string, body?: object) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), path === "tools/call" ? 15_000 : 3_000);
  try {
    const url = new URL(LOCAL_PROVIDER_HOST_BASE_URL);
    check(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.origin === LOCAL_PROVIDER_HOST_BASE_URL);
    const result = await localProviderHostJsonRequest<unknown>(`/providers/${provider}/${path}`, {
      signal: controller.signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    check(record(result) && result.ok === true && result.providerId === provider);
    return result;
  } catch {
    throw new StationUnavailable("Could not reach the local Holoprint station. Check the station and selected project.");
  } finally {
    clearTimeout(timeout);
  }
}

export async function findStation(): Promise<Printer | null> {
  try {
    const { provider: info } = await exchange("discover");
    check(record(info) && info.id === provider && info.provider_type === provider && info.provider_kind === "local" &&
      info.root_uri === "instafy://holoprint" && Array.isArray(info.capability_ids) &&
      info.capability_ids.length === 1 && info.capability_ids[0] === "print_review" &&
      Array.isArray(info.resources) && info.resources.length === 1 && info.resources[0]?.uri === profileUri);
    const advertised = info.tool_surfaces;
    check(Array.isArray(advertised) && advertised.length === tools.length &&
      tools.every(tool => advertised.some(item => item?.id === toolName(tool))));
    const { uri, exists, value } = await exchange("resources/read", { uri: profileUri });
    check(uri === profileUri && exists === true && record(value) && value.dryRun === true);
    exact(value, ["dryRun", "printer"]);
    validatePrinter(value.printer);
    return value.printer;
  } catch {
    return null;
  }
}

const knownFailures = new Set([
  "The model exceeds the bed or edge clearance. Reduce the scale or change orientation.",
  "Model surfaces intersect. Repair the mesh before preparing a print.",
  "Too many overlapping face bounds to verify. Simplify the mesh and try again.",
  "Separate shells require an operator to check the model before slicing.",
  "The slicer reported an unstable print. Try supports or another orientation.",
  "Slicer warning or repair. Check the geometry, orientation, supports and bed fit.",
  "The slicer did not produce a usable job. Check bed fit and scale.",
  "Open mesh. Close every boundary edge before printing.",
  "Inverted winding or zero volume. Orient each closed shell outward.",
  "Geometry check stopped or exceeded the time limit.",
]);

async function verifyManifest(receipt: Receipt, projectId: string, expected?: Plan) {
  const m = receipt.manifest;
  check(m && hash(receipt.digest));
  exact(m, ["version", "jobId", "dryRun", "expiresAt", "source", "printer", "settings", "mesh", "slice"]);
  check(m.version === 1 && m.jobId === receipt.jobId && m.dryRun === true && m.expiresAt === receipt.expiresAt);
  validatePlan(m);
  check(m.source.projectId === projectId);
  if (expected) {
    sameFields(m.source, expected.source);
    sameFields(m.settings, expected.settings);
    check(m.printer.id === expected.printer.id);
  }
  const { mesh, slice } = m;
  exact(mesh, ["sizeMm", "triangles", "components", "volumeMm3", "stlSha256"]);
  check(mesh.components === 1 && hash(mesh.stlSha256) && positive(mesh.volumeMm3) &&
    Number.isInteger(mesh.triangles) && mesh.triangles >= 4 && mesh.triangles <= 400_000 &&
    Array.isArray(mesh.sizeMm) && mesh.sizeMm.length === 3 && mesh.sizeMm.every((size, axis) =>
      positive(size) && size <= m.printer.bedMm[axis] - (axis === 2 ? 0 : 2 * m.printer.edgeClearanceMm)));
  exact(slice, ["engine", "profileSha256", "sha256", "bytes", "layers", "estimatedGrams", "estimatedTime"]);
  check(slice.engine === "PrusaSlicer 2.9.2" && hash(slice.profileSha256) && hash(slice.sha256) &&
    Number.isInteger(slice.bytes) && positive(slice.bytes) && slice.bytes <= 64 * 1024 * 1024 &&
    Number.isSafeInteger(slice.layers) && positive(slice.layers) && positive(slice.estimatedGrams) &&
    matches(slice.estimatedTime, /^(?:\d{1,8}[dhms] ){0,3}\d{1,8}[dhms]$/));
  check(receipt.digest === await sha256(new TextEncoder().encode(JSON.stringify(m))));
}

async function call(tool: Tool, projectId: string, args: Record<string, unknown>, plan?: Plan): Promise<Receipt> {
  check(identifier(projectId) && (tool === "prepare" || job(args.jobId)));
  const name = toolName(tool);
  const response = await exchange("tools/call", { name, arguments: args, initialization: { projectId } });
  check(response.name === name && record(response.value));
  const receipt = response.value as Receipt;
  const { jobId, dryRun, state, expiresAt, manifest } = receipt;
  // The station may be in a Linux guest with a slightly different clock.
  check(job(jobId) && (tool === "prepare" || args.jobId === jobId) && dryRun === true && states.includes(state) &&
    Number.isSafeInteger(expiresAt) && expiresAt > 0 && expiresAt <= Date.now() + 602_000);
  if (tool === "prepare") check(state === "preparing");
  if (tool === "finish") check(state === "completed" && args.digest === receipt.digest);
  if (tool === "cancel") check(state === "cancelled");

  const keys = ["jobId", "dryRun", "state", "expiresAt"];
  if (state === "failed") {
    exact(receipt, [...keys, "error"]);
    check(typeof receipt.error === "string");
    return { ...receipt, error: knownFailures.has(receipt.error)
      ? receipt.error : "The dry run stopped. Check the station terminal for details." };
  }
  if (state !== "preparing" && (manifest || ["awaiting_approval", "approved", "completed", "rejected"].includes(state))) {
    exact(receipt, [...keys, "manifest", "digest"]);
    await verifyManifest(receipt, projectId, plan);
  } else {
    exact(receipt, keys);
  }
  if (["preparing", "awaiting_approval", "approved"].includes(state)) check(expiresAt > Date.now());
  return receipt;
}

async function upload(plan: Plan, bytes: Uint8Array<ArrayBuffer>) {
  validatePlan(plan);
  check(bytes.byteLength > 0 && bytes.byteLength <= MAX_MODEL_BYTES);
  // Snapshot before hashing so the caller cannot swap the bytes during verification.
  const copy = new Uint8Array(bytes);
  const { originId, path, revision, blobOid } = plan.source;
  const [sha, oid] = await Promise.all([sha256(copy), gitBlobOid(copy)]);
  check(sha === plan.source.sha256 && oid === blobOid);
  const chunks = [];
  for (let i = 0; i < copy.length; i += 8192) chunks.push(String.fromCharCode(...copy.subarray(i, i + 8192)));
  return {
    source: { originId, path, revision, blobOid }, printerId: plan.printer.id,
    settings: plan.settings, glbBase64: btoa(chunks.join("")),
  };
}

export async function prepareReview(
  plan: Plan, bytes: Uint8Array<ArrayBuffer>, authorize: () => Promise<void>, signal?: AbortSignal,
): Promise<Receipt> {
  const expected = structuredClone(plan);
  const request = await upload(expected, bytes);
  signal?.throwIfAborted();
  await authorize();
  // Once sent, let the caller receive the handle even if the view changes. It
  // needs that handle to cancel the superseded job on the station.
  signal?.throwIfAborted();
  return call("prepare", expected.source.projectId, request, expected);
}

export async function getReview(projectId: string, jobId: string, plan: Plan): Promise<Receipt> {
  const expected = structuredClone(plan);
  validatePlan(expected);
  check(projectId === expected.source.projectId);
  return call("status", projectId, { jobId }, expected);
}

export async function finishReview(
  plan: Plan, bytes: Uint8Array<ArrayBuffer>, jobId: string, digest: string, authorize: () => Promise<void>, signal?: AbortSignal,
): Promise<Receipt> {
  check(job(jobId) && hash(digest));
  const expected = structuredClone(plan);
  const request = await upload(expected, bytes);
  signal?.throwIfAborted();
  await authorize();
  signal?.throwIfAborted();
  try {
    return await call("finish", expected.source.projectId, { jobId, digest, request }, expected);
  } catch (error) {
    // The station may already have consumed the approval. Read its verified
    // receipt once. Never replay a finish request or resend the model.
    if (!(error instanceof StationUnavailable) || signal?.aborted) throw error;
    const receipt = await getReview(expected.source.projectId, jobId, expected);
    check(receipt.digest === digest &&
      ["completed", "expired", "invalidated", "cancelled"].includes(receipt.state));
    return receipt;
  }
}

export async function cancelReview(projectId: string, jobId: string): Promise<void> {
  await call("cancel", projectId, { jobId });
}
