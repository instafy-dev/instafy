import { isRecord } from "../../../utils/isRecord";
import { readFileVersion, type FileHistoryScope, type FileVersionText } from "./fileVersionHistory";
import { isMapConfigPath, localLayerPath } from "./mapVersionPaths";

export { isMapConfigPath };

export type MapCoordinate = [number, number];
export interface MapFeature {
  layer: string;
  id: string;
  name: string;
  note?: string;
  description?: string;
  kind: "point" | "line" | "area";
  /** A point or line has one path. A polygon has an outline followed by its holes. */
  paths: MapCoordinate[][];
}
export type MapNote = { at: MapCoordinate; text: string };
export type MapVersionFile = FileVersionText & { path: string };

export interface FileVersionMap {
  rev: string;
  /** This identifies only map.config.json. A layer can change independently. */
  blobOid: string;
  title: string;
  attribution: string[];
  features: MapFeature[];
  notes: MapNote[];
  warnings: string[];
  files: MapVersionFile[];
}

const TOO_LARGE = "This map has too much data to compare in Studio.";
const INVALID = "Couldn’t read this saved map. Choose a version with a valid map configuration.";
const LAYER_TYPES = new Set(["points", "lines", "areas", "grid", "route", "legs", "heat"]);

function label(value: unknown, limit = 160) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function featureDetail(value: unknown) {
  const text = label(value, 501);
  return text.length > 500 ? text.slice(0, 499) + "…" : text;
}

function featureId(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value.length <= 160 ? value : "";
}

function coordinate(value: unknown): MapCoordinate | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const [lon, lat] = value;
  return Number.isFinite(lon) && Math.abs(lon) <= 180 && Number.isFinite(lat) && Math.abs(lat) <= 90
    ? [lon, lat] : null;
}

// Split multi-geometries into independently drawable shapes. Count invalid
// input too, so malformed and repeatedly referenced layers stay bounded.
function geometryReader() {
  let shapes = 0;
  let vertices = 0;
  function shape(type: string, value: unknown): Pick<MapFeature, "kind" | "paths"> | null {
    if (++shapes > 1000) throw new Error(TOO_LARGE);
    const kind = type === "Point" ? "point" : type === "LineString" ? "line" : type === "Polygon" ? "area" : null;
    if (!kind) return null;
    const rings = kind === "point" ? [[value]] : kind === "line" ? [value] : value;
    if (!Array.isArray(rings) || !rings.length) return null;
    const paths: MapCoordinate[][] = [];
    for (const ring of rings) {
      if (!Array.isArray(ring) || ring.length < (kind === "area" ? 4 : kind === "line" ? 2 : 1)) return null;
      const path: MapCoordinate[] = [];
      for (const vertex of ring) {
        if (++vertices > 25_000) throw new Error(TOO_LARGE);
        const point = coordinate(vertex);
        if (!point) return null;
        path.push(point);
      }
      const last = path[path.length - 1];
      if (kind === "area" && (path[0][0] !== last[0] || path[0][1] !== last[1])) return null;
      paths.push(path);
    }
    return { kind, paths };
  }
  return shape;
}

/** Read saved data only. Site scripts, style references, tiles and remote layers never run or load. */
export async function readMapVersion(
  scope: FileHistoryScope,
  commit: string,
  signal: AbortSignal,
): Promise<FileVersionMap> {
  if (!isMapConfigPath(scope.path)) throw new Error(INVALID);
  const root = scope.path.slice(0, -"map.config.json".length);
  const files: MapVersionFile[] = [];
  const parsed = new Map<string, unknown>();
  let totalBytes = 0;
  async function read(path: string) {
    signal.throwIfAborted();
    if (parsed.has(path)) return parsed.get(path);
    const file = await readFileVersion({ ...scope, path }, commit);
    signal.throwIfAborted();
    totalBytes += new TextEncoder().encode(file.text).length;
    if (totalBytes > 4 * 1024 * 1024) throw new Error(TOO_LARGE);
    files.push({ ...file, path });
    try {
      const value: unknown = JSON.parse(file.text.replace(/^\uFEFF/, ""));
      parsed.set(path, value);
      return value;
    } catch {
      throw new Error(INVALID);
    }
  }

  const config = await read(scope.path);
  if (!isRecord(config) || (config.version !== 1 && config.version !== 2) || !Array.isArray(config.layers)) {
    throw new Error(INVALID);
  }
  if (config.layers.length > 24) throw new Error(TOO_LARGE);
  const warnings = new Set<string>();
  const features: MapFeature[] = [];
  const layers = new Set<string>();
  const shape = geometryReader();
  let examined = 0;
  for (const layer of config.layers) {
    if (!isRecord(layer) || typeof layer.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(layer.id) ||
        layers.has(layer.id) || typeof layer.type !== "string" || !LAYER_TYPES.has(layer.type)) {
      warnings.add("Some layers have an unsupported type or identifier.");
      continue;
    }
    layers.add(layer.id);
    let data = layer.data;
    if (typeof data === "string") {
      const relative = localLayerPath(data);
      if (!relative) {
        warnings.add("Only embedded layers and JSON files in this map’s data folder are shown.");
        continue;
      }
      data = await read(root + relative);
    }
    if (!isRecord(data) || data.type !== "FeatureCollection" || !Array.isArray(data.features)) {
      warnings.add("Some layers don’t contain a GeoJSON feature collection.");
      continue;
    }
    examined += data.features.length;
    if (examined > 1000) throw new Error(TOO_LARGE);
    for (const feature of data.features) {
      const geometry = isRecord(feature) && feature.type === "Feature" ? feature.geometry : null;
      const invalid = "Some features have invalid coordinates or unsupported geometry.";
      if (!isRecord(geometry) || typeof geometry.type !== "string") {
        warnings.add(invalid);
        continue;
      }
      const properties = isRecord(feature.properties) ? feature.properties : {};
      const id = featureId(properties.id);
      const name = label(properties.name) || id || label(layer.title) || layer.id;
      const note = featureDetail(properties.note);
      const description = featureDetail(properties.description);
      const firstPart = features.length;
      const multi = geometry.type.startsWith("Multi");
      const type = multi ? geometry.type.slice(5) : geometry.type;
      const parts = multi ? geometry.coordinates : [geometry.coordinates];
      if (!Array.isArray(parts) || !parts.length) warnings.add(invalid);
      else for (const part of parts) {
        const drawn = shape(type, part);
        if (!drawn) {
          warnings.add(invalid);
          continue;
        }
        // A multi-geometry is one saved stop, even when drawn in several parts.
        const item: MapFeature = { layer: layer.id, id, name, ...drawn };
        if (features.length === firstPart) {
          if (note) item.note = note;
          if (description && description !== note) item.description = description;
        }
        features.push(item);
      }
    }
  }

  const notes: MapNote[] = [];
  const entries = config.notes ?? [];
  if (!Array.isArray(entries)) throw new Error(INVALID);
  if (entries.length > 100) throw new Error(TOO_LARGE);
  for (const note of entries) {
    const target = isRecord(note) ? note.at : null;
    let at = coordinate(target);
    if (isRecord(target)) {
      const id = featureId(target.id);
      const matches = features.filter(f => f.layer === target.layer && f.id === id);
      if (id && matches.length === 1 && matches[0].kind === "point") at = matches[0].paths[0][0];
    }
    const text = isRecord(note) ? label(note.text, 500) : "";
    if (at && text) notes.push({ at, text });
    else warnings.add("Some map notes couldn’t be placed.");
  }
  const credits = config.attribution ?? [];
  if (!Array.isArray(credits)) throw new Error(INVALID);
  if (credits.length > 16) throw new Error(TOO_LARGE);
  return {
    rev: commit, blobOid: files[0].blobOid, title: label(config.title) || scope.path.split("/")[1],
    attribution: credits.map(item => label(item, 500)).filter(Boolean),
    features, notes, warnings: [...warnings], files,
  };
}
