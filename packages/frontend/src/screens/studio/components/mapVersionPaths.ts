import { isRecord } from "../../../utils/isRecord";

import { isMapConfigPath } from "../../../workspace/artifactPath";

export { isMapConfigPath };

// A possible association for discovery. A comparison or restore must still
// check that the pinned map actually references the data file.
export function mapConfigFor(path: string) {
  if (isMapConfigPath(path)) return path;
  const root = path.split("/", 2).join("/") + "/";
  const relative = path.slice(root.length);
  const config = root + "map.config.json";
  return isMapConfigPath(config) && localLayerPath(relative) === relative ? config : null;
}

export function localLayerPath(data: string): string | null {
  const relative = data.replace(/^\.\//, "");
  if (!relative.startsWith("data/") || !/\.(?:geo)?json$/i.test(relative) ||
      relative.toLowerCase() === "data/version.json" || relative.length > 512 ||
      !relative.split("/").every(segment => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))) {
    return null;
  }
  return relative;
}

/** Look at declared sources only. A map folder may also hold spare datasets. */
export function referencesLayer(text: string, paths: ReadonlySet<string>) {
  let config: unknown;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return false;
  }
  if (!isRecord(config) || (config.version !== 1 && config.version !== 2) || !Array.isArray(config.layers)) {
    return false;
  }
  return config.layers.some(layer => {
    const path = isRecord(layer) && typeof layer.data === "string" ? localLayerPath(layer.data) : null;
    return path !== null && paths.has(path);
  });
}
