import { useState } from "react";
import { Button } from "../../components/Button";
import { Input } from "../../components/Input";
import type { PreviewTools } from "../ARWorkspace";
import type { ModelFile } from "../modelFile";
import { buildModel } from "./build";
import { captureObject, objectScanError } from "./depth";
import { PhotoScan } from "./PhotoScan";
import type { PhotoScanRequest } from "./types";

function ScanScale({ heightMm, percent, busy, onScale }: {
  heightMm: number;
  percent: number;
  busy: boolean;
  onScale: (percent: number) => void;
}) {
  const [height, setHeight] = useState("");
  const mm = /^\d+(?:[.,]\d+)?$/.test(height.trim()) ? Number(height.replace(",", ".")) : NaN;
  const scale = mm * 100 / heightMm;
  const valid = scale >= 10 && scale <= 300;
  const display = (value: number) => Math.round(heightMm * value / 10) / 10;
  const matched = Math.abs(scale - percent) < 0.000001;
  return <details className="rounded-xl bg-slate-100 p-3 dark:bg-white/5">
    <summary className="cursor-pointer">Check scale · estimated height {display(percent)} mm</summary>
    <p className="my-2 text-xs">Measure the real object from base to top. Applying its height scales the width
      and depth in proportion. Check another dimension before relying on the fit.</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-32 flex-1">Measured height (mm)
        <Input size="sm" inputMode="decimal" value={height} disabled={busy}
          aria-invalid={Boolean(height) && !valid} onChange={event => setHeight(event.target.value)} />
      </label>
      <Button size="sm" variant="outline" isDisabled={busy || !valid || matched}
        onPress={() => onScale(scale)}>Apply scale</Button>
      {percent !== 100 && <Button size="sm" variant="ghost" isDisabled={busy}
        onPress={() => { setHeight(""); onScale(100); }}>Reset scale</Button>}
    </div>
    {height && (valid ? <p className="mt-2 text-xs" role="status">
      {matched ? "Applied height" : "Proposed height"} {display(scale)} mm at {Math.round(scale * 100) / 100}%.
    </p> : <p className="mt-2 text-xs" role="alert">Enter a height between {display(10)} and {display(300)} mm.
      Check the units or try another scan.</p>)}
  </details>;
}

// Keep only the original outlines in this local draft. Reversing the cycle
// preserves Front and every adjacent pair. Undo rebuilds the original order.
function turnTools(request: PhotoScanRequest, reversed: boolean): PreviewTools {
  return {
    correction: ({ disabled, rebuild }) => (
      <div className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-100 p-2 dark:bg-white/5">
        <p role="status" className="min-w-36 flex-1 text-xs">{reversed
          ? "Turn order reversed. The first view is still the front."
          : "If the front moved right on your first turn, reverse the order."}</p>
        <Button size="sm" variant="outline" className="min-w-36" isDisabled={disabled}
          onPress={() => rebuild(async signal => {
            const [front, ...other] = request.views;
            const bytes = await buildModel(reversed ? request : { ...request, views: [front, ...other.reverse()] }, signal);
            return { file: { format: "glb", bytes }, tools: turnTools(request, !reversed) };
          }, "Couldn’t change the turn order. Your previous model is still open.")}>
          {reversed ? "Undo reversal" : "Reverse turn order"}
        </Button>
      </div>
    ),
  };
}

export interface ScanWorkspaceProps {
  closing?: boolean;
  depthAvailable: boolean;
  onHasViews: (hasViews: boolean) => void;
  onOpen: (file: ModelFile, signal: AbortSignal, tools: PreviewTools) => Promise<void>;
  onCancel: () => void;
}

export default function ScanWorkspace({ closing, depthAvailable, onHasViews, onOpen, onCancel }: ScanWorkspaceProps) {
  async function captureDepth(signal: AbortSignal) {
    onHasViews(true);
    try {
      const file = await captureObject(signal);
      if (!file || signal.aborted) return;
      await onOpen(file, signal, file.format === "glb" ? { calibration: ScanScale } : {
        warning: "Couldn’t create an editable shape. You can preview or save the original USDZ, " +
          "which may include photo textures. Try eight photos for an editable model.",
      });
    } catch (error) {
      throw new Error(objectScanError(error));
    } finally {
      if (!signal.aborted) onHasViews(false);
    }
  }

  return <PhotoScan closing={closing} onHasViews={onHasViews} onCancel={onCancel}
    onDepthScan={depthAvailable ? captureDepth : undefined}
    onOpen={async (bytes, signal, request) => {
      await onOpen({ format: "glb", bytes }, signal, turnTools(request, false));
      if (!signal.aborted) onHasViews(false);
    }} />;
}
