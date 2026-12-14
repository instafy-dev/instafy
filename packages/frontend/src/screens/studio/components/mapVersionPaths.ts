import { isRecord } from "../../../utils/isRecord";

export function isMapConfigPath(path: string) {
  return /^sites\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/map\.config\.json$/.test(path);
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
