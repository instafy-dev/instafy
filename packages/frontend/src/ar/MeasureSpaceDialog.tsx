import { useEffect, useState } from "react";
import { Camera } from "iconoir-react";
import { Button } from "../components/Button";
import { Input } from "../components/Input";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../components/aria/StudioModal";
import { useVisualViewportBounds } from "../hooks/useVisualViewportBounds";
import { capabilities, measure } from "./nativeAR";
import { spaceWidth, widthNote } from "./spaceWidth";

export default function MeasureSpaceDialog({ onClose, onUse }: {
  onClose: () => void;
  onUse?: (note: string) => void;
}) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [width, setWidth] = useState("");
  const [estimate, setEstimate] = useState<number>();
  const [clearance, setClearance] = useState("10");
  const size = spaceWidth(width, clearance);
  const approximate = estimate !== undefined && size?.gap === estimate;
  const bounds = useVisualViewportBounds();
  // On phones the keyboard can cover the bottom of the sheet before the
  // native web view reports its shorter height. Move up as soon as we focus.
  const compact = bounds.width < 480 || bounds.height < 550;
  const short = bounds.height < 275;

  useEffect(() => {
    let active = true;
    void capabilities().then(status => { if (active) setAvailable(status.measure); });
    return () => { active = false; };
  }, []);

  async function capture() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const metres = await measure();
      if (metres === null) return;
      const mm = Math.round(metres * 1000);
      if (mm < 1 || mm > 999999) throw new Error();
      setWidth(String(mm));
      setEstimate(mm);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <StudioDialogModal isOpen isDismissable={!busy} isKeyboardDismissDisabled={busy}
    onOpenChange={open => { if (!open && !busy) onClose(); }}
    style={bounds}
    className="max-sm:has-[input:focus]:items-start"
    modalStyle={{ maxHeight: `calc(${bounds.height}px - max(var(--instafy-safe-area-inset-top, 0px), 1rem) - max(var(--instafy-safe-area-inset-bottom, 0px), 1rem))` }}
    dialogClassName={short ? "overflow-y-auto overscroll-contain" : undefined}
    size="sm" layout="editor" gutter="responsive" dialogAriaLabel="Measure a space">
    <StudioDialogHeader title="Measure a space" onClose={onClose} closeButtonDisabled={busy} className={compact ? "!py-1" : undefined} />
    <StudioDialogBody scrollable={!short} className={`text-sm text-slate-700 dark:text-slate-200 ${compact ? "!py-2 space-y-2" : "space-y-4"}`}>
      <p>Measure straight across the opening. Keep both ends at the same height and depth.</p>
      {available && <Button variant="outline" className="w-full" isDisabled={busy}
        onPress={() => void capture()}>
        <Camera className="h-4 w-4" aria-hidden="true" />
        {estimate === undefined ? "Measure with camera" : "Measure again"}
      </Button>}
      {failed && <p role="alert">Couldn’t measure with the camera. Enter the width below or try again.</p>}
      <div className="grid grid-cols-2 items-end gap-3">
        <label className="min-w-0 space-y-1.5">
          <span>Width (mm)</span>
          <Input inputMode="decimal" autoComplete="off" disabled={busy} value={width} placeholder="e.g. 1000"
            className="text-base tabular-nums" onChange={event => { setWidth(event.target.value); setFailed(false); }} />
        </label>
        <label className="min-w-0 space-y-1.5">
          <span>Side gap (mm)</span>
          <Input inputMode="decimal" autoComplete="off" disabled={busy} value={clearance}
            className="text-base tabular-nums" onChange={event => setClearance(event.target.value)} />
        </label>
      </div>
      {estimate !== undefined && <p className="text-xs">Camera estimate of {estimate} mm. Check with a tape measure before relying on a close fit.</p>}
      <div role="status" className="rounded-xl bg-slate-100 px-4 py-3 dark:bg-white/5">
        {size ? <div className="flex items-center justify-between gap-2">
          <span>Outer width</span>
          <strong className="text-lg tabular-nums">{approximate ? "≈ " : ""}{size.outer} mm</strong>
        </div> : width ? "Use up to one decimal place. The opening must be wider than both gaps combined."
          : "Enter a width to see how much room is left."}
      </div>
    </StudioDialogBody>
    <StudioDialogFooter padding="default" divider className={compact ? "!py-2" : undefined}>
      <Button variant="primary" className="w-full" isDisabled={!size || busy || !onUse}
        onPress={() => { if (size && !busy) onUse?.(widthNote(size, approximate)); }}>Add to draft</Button>
    </StudioDialogFooter>
  </StudioDialogModal>;
}
