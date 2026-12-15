import type { SavedModelActionProps } from "../frontendFeatureModule";
import { previewFormat, previewModel } from "../../ar/nativeAR";
import { gitBlobOid } from "../../utils/gitBlobOid";
import { placementAsset } from "./placementAsset";
import {
  createPlacementCode, matchesPlacementScope, parsePlacementCode, verifyPlacementCode,
  type Placement, type PlacementCode, type Saved, type Scope,
} from "./placementCode";

export type PlacementReview = { saved: Saved; code: PlacementCode; text: string };
export type Provided = { saved: Saved; placement: Placement };
export type Size = { width: number; depth: number; height: number };

export function scopeFor(viewer: SavedModelActionProps): Scope {
  return {
    projectId: viewer.projectId, originId: viewer.originId, path: viewer.path,
    liveBlobOid: viewer.history?.liveBlobOid ?? viewer.blobOid,
  };
}

// A code can't choose a path, origin, station, or user. Resolve only the
// viewer's selected file using the receiving device's own workspace access.
export async function resolvePlacement(
  viewer: SavedModelActionProps,
  request: Provided | string | null,
  signal: AbortSignal,
): Promise<PlacementReview> {
  signal.throwIfAborted();
  if (viewer.blockedReason) throw new Error();
  const scope = scopeFor(viewer);
  if (typeof request === "string") {
    const code = parsePlacementCode(request);
    if (!viewer.history || !await matchesPlacementScope(scope, code)) throw new Error();
    signal.throwIfAborted();
    const saved = await viewer.history.read(code.revision, signal);
    signal.throwIfAborted();
    await verifyPlacementCode(scope, saved, code);
    signal.throwIfAborted();
    return { saved, code, text: request };
  }

  const saved = request?.saved ?? await viewer.readSaved(signal);
  // A station snapshot may be older than the current workspace head. Recheck
  // its source without substituting a later revision, even of identical bytes.
  if (request) {
    if (await gitBlobOid(saved.bytes) !== viewer.blobOid ||
        (viewer.history?.selectedRevision && viewer.history.selectedRevision !== saved.revision)) throw new Error();
    await viewer.verifySaved(signal);
  }
  signal.throwIfAborted();
  const placement = request?.placement ?? { orientation: "upright", scalePermille: 1000 };
  const text = await createPlacementCode(scope, saved, placement);
  signal.throwIfAborted();
  return { saved, code: parsePlacementCode(text), text };
}

export class PlacementSourceError extends Error {}

export async function openPlacement(
  viewer: SavedModelActionProps, review: PlacementReview, size: Size, signal: AbortSignal,
) {
  const { code, saved } = review;
  const scope = scopeFor(viewer);
  signal.throwIfAborted();
  if (viewer.blockedReason) throw new Error();
  await verifyPlacementCode(scope, saved, code);
  signal.throwIfAborted();
  const { file, sizeMm } = await placementAsset(saved.bytes, code.placement, previewFormat(), signal);
  const expected = [size.width, size.depth, size.height];
  if (!sizeMm.every((value, i) => Math.abs(value - expected[i]) <= 0.01)) throw new Error();
  // Conversion can be slow. Revalidate access and the rendered live blob at
  // the last asynchronous boundary before invoking the native viewer.
  signal.throwIfAborted();
  try {
    await viewer.verifySaved(signal);
  } catch {
    signal.throwIfAborted();
    throw new PlacementSourceError("Couldn’t verify the saved version. Reopen the model and check your access.");
  }
  signal.throwIfAborted();
  if (Date.now() >= code.expiresAt || document.hidden) throw new Error();
  await previewModel(file);
}
