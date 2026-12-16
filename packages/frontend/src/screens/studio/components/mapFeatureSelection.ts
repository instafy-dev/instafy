import { latestMapRevision } from "./savedMapInputs";
import { isRecord } from "../../../utils/isRecord";
import { isArtifactPath } from "../../../workspace/artifactPath";
import { OBJECT_ID, readFileVersion, type FileHistoryScope } from "./fileVersionHistory";
import { isMapConfigPath, localLayerPath } from "./mapVersionPaths";

export type MapFeatureProof = { layerId: string; featureId: string; configBlobOid: string; layerBlobOid: string };
export type VerifiedMapFeature = MapFeatureProof & { state: "verified"; mapConfigPath: string; revision: string };
export type MapSelection = VerifiedMapFeature | { state: "reselect" };
/** Only selection belongs in a message. The label and dirty-file check are local to Studio. */
export type MapFeatureDetails = { selection: MapSelection; label?: string; layerPath?: string };

const ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,95}$/;
const INVALID = "Select the place again on the current map.";

/** Accept identifiers and content hashes only. The site cannot nominate a path or a revision. */
export function parseMapFeatureProof(value: unknown): MapFeatureProof | null {
  if (!isRecord(value) || Object.keys(value).length !== 4 ||
      !["layerId", "featureId", "configBlobOid", "layerBlobOid"].every(key => Object.hasOwn(value, key))) return null;
  const { layerId, featureId, configBlobOid, layerBlobOid } = value;
  if (typeof layerId !== "string" || !ID.test(layerId) || typeof featureId !== "string" || !ID.test(featureId) ||
      typeof configBlobOid !== "string" || !OBJECT_ID.test(configBlobOid) ||
      typeof layerBlobOid !== "string" || !OBJECT_ID.test(layerBlobOid)) return null;
  return { layerId, featureId, configBlobOid, layerBlobOid };
}

function featureLabel(name: unknown, id: string) {
  // Avoid displaying links, viewer labels, opaque tokens or raw coordinates in the composer.
  if (typeof name === "string" && name.length <= 32 && /\p{L}/u.test(name) &&
      /^[\p{L}\p{M}\p{N} ,’'&()—–·-]+$/u.test(name) && !/[a-z0-9-]{20,}/i.test(name)) {
    return name.trim().replace(/ +/g, " ");
  }
  return id.length <= 24 && !/[a-z0-9_-]{20,}|\./i.test(id) ? id : "Map feature";
}

function selectedLabel(data: unknown, featureId: string) {
  if (!isRecord(data) || data.type !== "FeatureCollection" || !Array.isArray(data.features)) throw new Error(INVALID);
  let label: string | undefined;
  for (const feature of data.features) {
    if (!isRecord(feature) || !isRecord(feature.properties)) continue;
    const { id, name } = feature.properties;
    if ((typeof id !== "string" && !Number.isSafeInteger(id)) || String(id) !== featureId) continue;
    if (label || feature.type !== "Feature" || !isRecord(feature.geometry)) throw new Error(INVALID);
    label = featureLabel(name, String(id));
  }
  if (!label) throw new Error(INVALID);
  return label;
}

/** Resolve the rendered bytes at one current, authorized workspace revision.
 * A layer can change without its config, and an unrelated save can advance HEAD. */
export async function verifyMapFeature(
  scope: FileHistoryScope, proof: MapFeatureProof, signal: AbortSignal, receipt?: string,
): Promise<MapFeatureDetails> {
  signal.throwIfAborted();
  const checked = parseMapFeatureProof(proof);
  if (!checked || !isMapConfigPath(scope.path)) throw new Error(INVALID);
  const head = await latestMapRevision(scope, "blocking");
  signal.throwIfAborted();
  if (!head || (head.blobOid != null && head.blobOid !== checked.configBlobOid)) throw new Error(INVALID);

  const revision = head.rev;
  async function read(path: string, expected: string): Promise<unknown> {
    // The head and the event may arrive out of order. Neither alone can
    // confirm a place when they disagree. Require the same bytes in both.
    if (receipt !== undefined && receipt !== revision) {
      if (typeof receipt !== "string" || !OBJECT_ID.test(receipt)) throw new Error(INVALID);
      const saved = await readFileVersion({ ...scope, path }, receipt);
      signal.throwIfAborted();
      if (saved.blobOid !== expected) throw new Error(INVALID);
    }
    const file = await readFileVersion({ ...scope, path }, revision);
    signal.throwIfAborted();
    if (file.blobOid !== expected) throw new Error(INVALID);
    try { return JSON.parse(file.text.replace(/^\uFEFF/, "")); } catch { throw new Error(INVALID); }
  }
  const config = await read(scope.path, checked.configBlobOid);
  if (!isRecord(config) || (config.version !== 1 && config.version !== 2) ||
      !Array.isArray(config.layers) || config.layers.length > 24) throw new Error(INVALID);

  const ids = new Set<string>();
  let data: unknown;
  for (const layer of config.layers) {
    if (!isRecord(layer) || typeof layer.id !== "string" || ids.has(layer.id)) throw new Error(INVALID);
    ids.add(layer.id);
    if (layer.id === checked.layerId) data = layer.data;
  }
  let layerPath = scope.path;
  if (typeof data === "string") {
    const relative = localLayerPath(data);
    if (!relative) throw new Error(INVALID);
    layerPath = scope.path.slice(0, -"map.config.json".length) + relative;
    if (!isArtifactPath(layerPath)) throw new Error(INVALID);
    data = await read(layerPath, checked.layerBlobOid);
  } else if (checked.layerBlobOid !== checked.configBlobOid) throw new Error(INVALID);

  return {
    selection: { ...checked, state: "verified", mapConfigPath: scope.path, revision },
    label: selectedLabel(data, checked.featureId),
    layerPath,
  };
}
