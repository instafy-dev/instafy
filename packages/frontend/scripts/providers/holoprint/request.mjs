import { createHash } from "node:crypto";

export const MAX_GLB = 12 * 1024 * 1024;
export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const fingerprint = value => sha256(JSON.stringify(value));

export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function exact(value, keys) {
  requireThat(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)),
  "Unexpected or missing fields.");
}

export function identifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(value);
}

export function printerProfile(id) {
  requireThat(identifier(id), "Choose a station printer ID.");
  return Object.freeze({
    id, profile: "fff-pla-dry-run-v1", bedMm: Object.freeze([250, 210, 220]),
    edgeClearanceMm: 5, nozzleMicrons: 400, filamentMicrons: 1750, material: "PLA",
  });
}

// Rebuild every object in a fixed order. Only scalar choices cross the process
// boundary. The station owns profiles, filenames, slicer options and destinations.
export function readRequest(input, projectId, printer) {
  exact(input, ["source", "printerId", "settings", "glbBase64"]);
  requireThat(input.printerId === printer.id, "The selected printer does not match this station.");
  exact(input.source, ["originId", "path", "revision", "blobOid"]);
  const { originId, path, revision, blobOid } = input.source;
  requireThat(identifier(originId) && typeof path === "string" && path.length <= 384 &&
    /^[\p{L}\p{N}\p{M} _.()'/-]+\.glb$/iu.test(path) &&
    path.split("/").every(p => p && p !== "." && p !== ".." && p.trim() === p),
  "Expected a workspace origin and a relative GLB path.");
  requireThat([revision, blobOid].every(v => typeof v === "string" && /^[a-f0-9]{40}$/.test(v)),
    "Choose a saved Git revision and its full blob ID.");

  exact(input.settings, ["scalePermille", "orientation", "layerMicrons", "infillPercent", "supports", "quantity"]);
  const { scalePermille, orientation, layerMicrons, infillPercent, supports, quantity } = input.settings;
  requireThat(Number.isInteger(scalePermille) && scalePermille >= 100 && scalePermille <= 3000 &&
    ["upright", "on-back"].includes(orientation) && [150, 200].includes(layerMicrons) &&
    [15, 25].includes(infillPercent) && typeof supports === "boolean" && quantity === 1,
  "Choose a supported scale, orientation, layer height, infill, support setting and one copy.");

  const encoded = input.glbBase64;
  requireThat(typeof encoded === "string" && encoded.length > 0 && encoded.length <= MAX_GLB / 3 * 4,
    "Choose a GLB up to 12 MiB.");
  const bytes = Buffer.from(encoded, "base64");
  requireThat(bytes.toString("base64") === encoded, "Invalid GLB encoding.");
  const actual = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  requireThat(blobOid === actual, "The GLB does not match the selected file. Reopen it before preparing a job.");
  return {
    bytes,
    plan: {
      source: { projectId, originId, path, revision, blobOid, sha256: sha256(bytes) },
      printer, settings: { scalePermille, orientation, layerMicrons, infillPercent, supports, quantity },
    },
  };
}
