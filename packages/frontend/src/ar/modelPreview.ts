import { editedGlb, initialEdit, type Edit } from "./glb";
import { readModel, type ModelFile, type ModelFormat } from "./modelFile";
import { disposeModel, exportUsdz, loadScene, type ModelScene } from "./modelScene";
import { previewFormat, previewModel } from "./nativeAR";

export type Asset = { file: ModelFile; scene?: ModelScene };

export async function prepare(file: ModelFile): Promise<Asset> {
  if (file.format === "glb") return { file, scene: await loadScene(file.bytes) };
  // USDZ is opaque here. Only the native viewer validates and opens the archive.
  const { buffer, byteOffset, byteLength } = file.bytes;
  if (new DataView(buffer, byteOffset, byteLength).getUint32(0, true) !== 0x04034b50) {
    throw new Error("Invalid USDZ.");
  }
  return { file };
}

export function modelCopy({ file }: Asset, edit: Edit): ModelFile {
  return file.format === "glb" ? { format: "glb", bytes: editedGlb(file.bytes, edit) } : file;
}

export async function previewAsset(asset: Asset, edit: Edit, signal: AbortSignal) {
  if (signal.aborted) return;
  const file = previewFormat() === "usdz" && asset.scene
    ? { format: "usdz" as const, bytes: await exportUsdz(asset.scene, edit) }
    : modelCopy(asset, edit);
  if (!signal.aborted) await previewModel(file);
}

// Chat owns a temporary scene. Files retains its scene for editing after preview.
export async function previewWorkspaceModel(url: string, format: ModelFormat, signal: AbortSignal) {
  if (signal.aborted) return;
  const bytes = await readModel(url, signal);
  if (signal.aborted) return;
  const asset = await prepare({ format, bytes });
  try {
    await previewAsset(asset, initialEdit, signal);
  } finally {
    if (asset.scene) disposeModel(asset.scene.model);
  }
}
