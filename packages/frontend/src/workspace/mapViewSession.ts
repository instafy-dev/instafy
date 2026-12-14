import { isRecord } from "../utils/isRecord";
import { isArtifactPath, isMapConfigPath } from "./artifactPath";
import { isSitePreviewId } from "./conversationSurfaces";
import { conversationLayoutKey, mapViewSessionKey } from "./workspaceTabPersistence";

export type MapViewScope = { chat: string; previewId: string; folder: string };
export type MapView = {
  camera: [number, number, number, number, number];
  off: number[];
  on: number[];
};
type Entry = { previewId: string; folder: string; view: MapView };

// Match the maximum open previews in a conversation. Camera coordinates stay
// in this tab, separate from both the device layout and the controller wire.
const MAX_VIEWS = 10;

function sessionKey(chat: string) {
  if (!chat.startsWith("controller:")) return null;
  const ids: unknown = JSON.parse(chat.slice("controller:".length));
  if (!Array.isArray(ids) || ids.length !== 3 || !ids.every(id => typeof id === "string" && id)) return null;
  return mapViewSessionKey(conversationLayoutKey(chat));
}

function isMapFolder(folder: unknown): folder is string {
  return typeof folder === "string" && isMapConfigPath(`${folder}/map.config.json`) && isArtifactPath(folder);
}

function isMapView(value: unknown): value is MapView {
  if (!isRecord(value) || Object.keys(value).length !== 3 ||
      !["camera", "off", "on"].every(name => Object.hasOwn(value, name))) return false;
  const { camera, off, on } = value;
  if (!Array.isArray(camera) || camera.length !== 5 || !Array.isArray(off) || !Array.isArray(on) ||
      off.length + on.length > 24) return false;
  if ([camera, off, on].some(values => Object.keys(values).length !== values.length)) return false;
  const [lng, lat, zoom, bearing, pitch] = camera;
  const layers = [...off, ...on];
  return camera.every(Number.isFinite) && Math.abs(lng) <= 180 && Math.abs(lat) <= 90 &&
    zoom >= 0 && zoom <= 24 && Math.abs(bearing) <= 180 && pitch >= 0 && pitch <= 85 &&
    layers.every(id => Number.isInteger(id) && id >= 0 && id <= 0xffffffff) &&
    new Set(layers).size === layers.length;
}

function load(key: string): Entry[] {
  const raw = sessionStorage.getItem(key);
  if (!raw || raw.length > 8192) return [];
  try {
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items) || items.length > MAX_VIEWS) return [];
    return items.filter(item => isRecord(item) && Object.keys(item).length === 3 &&
      isSitePreviewId(item.previewId) && isMapFolder(item.folder) && isMapView(item.view));
  } catch { return []; }
}

export function readMapView({ chat, previewId, folder }: MapViewScope): MapView | null {
  try {
    const key = sessionKey(chat);
    if (!key) return null;
    return load(key).find(item => item.previewId === previewId && item.folder === folder)?.view ?? null;
  } catch { return null; }
}

export function saveMapView({ chat, previewId, folder }: MapViewScope, value: unknown): void {
  try {
    const key = sessionKey(chat);
    if (!key || !isSitePreviewId(previewId) || !isMapFolder(folder) || !isMapView(value)) return;
    const items = load(key).filter(item => item.previewId !== previewId);
    const view: MapView = { camera: [...value.camera], off: [...value.off], on: [...value.on] };
    items.unshift({ previewId, folder, view });
    sessionStorage.setItem(key, JSON.stringify(items.slice(0, MAX_VIEWS)));
  } catch { /* The map still works when storage is disabled or full. */ }
}

export function forgetMapView(chat: MapViewScope["chat"], previewId: string): void {
  try {
    const key = sessionKey(chat);
    if (!key) return;
    const items = load(key).filter(item => item.previewId !== previewId);
    if (items.length) sessionStorage.setItem(key, JSON.stringify(items));
    else sessionStorage.removeItem(key);
  } catch { /* Storage unavailable. */ }
}
