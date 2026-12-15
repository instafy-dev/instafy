import { useEffect, useLayoutEffect, useRef } from "react";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Camera } from "iconoir-react";
import { useCameraFrames } from "../../camera/useCameraFrames";
import { Button } from "../../components/Button";
import { looksUnchanged } from "./coverage";
import { extractSilhouette } from "./photoMask";
import { consistentScale, MAX_EDGE, VIEW_COUNT, type ScanPhoto } from "./types";

type Sample = { photo: ScanPhoto; issue?: never } | { issue: string; photo?: never };

function analyze(image: ImageData): Sample {
  let outline;
  try {
    outline = extractSilhouette(image);
  } catch (error) {
    return { issue: error instanceof Error ? error.message : "Check the outline and try again." };
  }
  const { data, width } = image;
  const fingerprint = bytesToHex(sha256(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
  // Highlight the exact outline we would accept, including open spaces.
  // Never draw the guide into the source used for the next measurement.
  const { mask } = outline;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || (mask[i - 1] && mask[i + 1] && mask[i - width] && mask[i + width])) continue;
    for (const p of [i, i + 1, i + width]) {
      data[4 * p] = 0;
      data[4 * p + 1] = 210;
      data[4 * p + 2] = 205;
    }
  }
  return { photo: { ...outline, fingerprint } };
}

export function useScanCamera(closing: boolean) {
  const preview = useRef<HTMLCanvasElement>(null);
  const camera = useCameraFrames({
    lens: "environment",
    maxWidth: MAX_EDGE,
    maxHeight: MAX_EDGE,
    intervalMs: 125,
    unavailable: "Couldn’t open the camera. Check camera access or choose photos instead.",
    interrupted: "Camera interrupted. Start it again or choose photos.",
    resized: "Camera orientation changed. Restore the original view and start the camera again.",
    analyze(image) {
      const canvas = preview.current;
      if (!canvas) return null;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error();
      if (canvas.width !== image.width) canvas.width = image.width;
      if (canvas.height !== image.height) canvas.height = image.height;
      const sample = analyze(image);
      ctx.putImageData(image, 0, 0);
      return sample;
    },
  });
  const { stop } = camera;
  useLayoutEffect(() => {
    if (closing) stop();
  }, [closing, stop]);
  return { ...camera, preview };
}

function heightRatio({ mask, width, height }: ScanPhoto) {
  const first = Math.floor(mask.indexOf(1) / width);
  const last = Math.floor(mask.lastIndexOf(1) / width);
  return (last - first + 1) / Math.max(width, height);
}

export function ScanCamera({ camera, photos, active, direction, onCapture }: {
  camera: ReturnType<typeof useScanCamera>;
  photos: ScanPhoto[];
  active: number;
  direction: string;
  onCapture: (photo: ScanPhoto) => void;
}) {
  const { frame, preview, stop } = camera;
  const photo = frame?.photo;
  const replacing = active < photos.length;
  const others = photos.filter((_, i) => i !== active);
  const duplicate = photo && others.some(item => item.fingerprint === photo.fingerprint);
  // Multiple outliers can come from the file picker. In that case there
  // is no valid reference height yet. Allow correcting one view at a time.
  const scales = others.map(heightRatio);
  const conflict = scales.length > 1 && !consistentScale(scales);
  const moved = photo && !conflict && !consistentScale([...scales, heightRatio(photo)]);
  const issue = !frame ? "Starting camera…" : frame.issue ??
    (duplicate ? "Already captured. Turn the object to the next angle." :
      moved ? "Match the earlier height in the frame. Check distance and zoom." : null);

  const unchanged = !issue && photo && !replacing && active > 0 && looksUnchanged(photos[active - 1], photo);
  const hint = unchanged ? "The outline looks the same. Check the 45° turn before capturing." : conflict ? "Earlier views differ in height. Check distance and zoom as you retake them." :
    "Check the highlighted outline before capturing.";

  useEffect(() => {
    const timeout = window.setTimeout(stop, 90_000);
    return () => window.clearTimeout(timeout);
  }, [active, stop]);

  return <div data-testid="photo-scan" className="flex flex-col gap-3">
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-semibold">{replacing ? "Retake" : "View"} {active + 1} of {VIEW_COUNT} · {direction}</h3>
      <Button size="sm" variant="outline" onPress={stop}>Stop camera</Button>
    </div>
    <div className="grid grid-cols-8 gap-1" aria-hidden="true">
      {Array.from({ length: VIEW_COUNT }, (_, i) =>
        <span key={i} className={`h-1 rounded-full ${active === i ? "bg-sky-600" :
          photos[i] ? "bg-teal-500" : "bg-slate-200 dark:bg-white/15"}`} />)}
    </div>
    <p>{replacing ? "Match the selected angle. Keep the camera fixed." : active === 0 ?
      "Face the front toward the camera. Leave a margin all around." :
      active === 1 ? "Turn 45° clockwise from above. The front moves left in the picture." :
      "Keep the camera fixed. Turn the object another 45° clockwise from above."}</p>
    <canvas ref={preview} aria-label="Live camera with detected outline"
      className="h-[min(42dvh,22rem)] w-full rounded-xl bg-slate-950 object-contain" />
    <p className="min-h-10" role="status">{issue ?? hint}</p>
    <Button size="lg" variant="primary" icon={<Camera className="size-5" />} isDisabled={!photo || !!issue}
      onPress={() => { if (photo && !issue) onCapture(photo); }}>
      Capture view {active + 1}
    </Button>
  </div>;
}
