import { Vector3 } from "three";
import { initialEdit, transformedGlb } from "../../ar/glb";
import type { ModelFile, ModelFormat } from "../../ar/modelFile";
import { disposeModel, exportUsdz, loadScene, modelBounds } from "../../ar/modelScene";
import type { Orientation } from "./perspectiveProjection";

export async function placementAsset(
  bytes: Uint8Array<ArrayBuffer>,
  { scalePermille, orientation }: { scalePermille: number; orientation: Orientation },
  format: ModelFormat,
  signal: AbortSignal,
): Promise<{ file: ModelFile; sizeMm: readonly [number, number, number] }> {
  signal.throwIfAborted();
  if (!Number.isInteger(scalePermille) || scalePermille < 100 || scalePermille > 3000 ||
      (orientation !== "upright" && orientation !== "on-back") || (format !== "glb" && format !== "usdz")) {
    throw new Error("Choose a supported AR scale, orientation and format.");
  }

  // Both viewers use Y-up metres. On its back the model maps to (x, z, -y).
  // Bake placement once, below the neutral root used by the USDZ exporter.
  const glb = transformedGlb(bytes, scalePermille / 1000, orientation === "on-back"
    ? [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] : [0, 0, 0, 1]);
  // The loader consumes the entire buffer. Own the no-op input as well, even
  // when the selected revision was a subarray of a larger download.
  const placed = glb === bytes ? new Uint8Array(bytes) : glb;
  const scene = await loadScene(placed);
  try {
    signal.throwIfAborted();
    const span = modelBounds(scene.model).getSize(new Vector3()).multiplyScalar(1000);
    const output = format === "usdz" ? await exportUsdz(scene, initialEdit) : placed;
    signal.throwIfAborted();
    return { file: { format, bytes: output }, sizeMm: [span.x, span.z, span.y] };
  } finally {
    disposeModel(scene.model);
  }
}
