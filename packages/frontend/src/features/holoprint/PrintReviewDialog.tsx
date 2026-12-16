import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { InlineNotice } from "../../components/InlineNotice";
import { LoadingStatus } from "../../components/LoadingStatus";
import { Select } from "../../components/Select";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../components/aria/StudioModal";
import BedPreview from "./BedPreview";
import { PerspectiveButton } from "./PerspectiveAction";
import { PlacementButton } from "./PlacementAction";
import { attachment, connect, loadSnapshot, type ReviewInput, type Snapshot } from "./reviewAccess";
import type { Receipt, Settings } from "./station";
import { usePrintReview, type Dimensions } from "./usePrintReview";

type Props = ReviewInput & { close: () => void };
const unavailable = "Couldn’t open this saved model. Check the station and Holoprint access in Extensions.";
const muted = "text-xs text-slate-600 dark:text-slate-300";
const defaults: Settings = {
  scalePermille: 1000, orientation: "upright", layerMicrons: 200, infillPercent: 15, supports: false, quantity: 1,
};

export default function PrintReviewDialog(props: Props) {
  // Never retarget an open dialog to a newly loaded model.
  const [viewer] = useState(props);
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failure, setFailure] = useState("");
  const request = useRef<AbortController | null>(null);
  const blocked = props.blockedReason ?? (viewer.blobOid !== props.blobOid ? "The model changed. Reopen print review." : null);

  const open = useCallback(async (attach: boolean) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const key = attach ? await connect(viewer.projectId, signal) : await attachment(viewer.projectId);
      signal.throwIfAborted();
      if (key) {
        const saved = await loadSnapshot(viewer, key, signal);
        if (!signal.aborted) setSnapshot(saved);
      }
    } catch {
      if (!signal.aborted) setFailure(unavailable);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [viewer]);

  useLayoutEffect(() => {
    if (blocked) {
      request.current?.abort();
      setSnapshot(undefined);
      setFailure(blocked);
    }
    return () => request.current?.abort();
  }, [blocked]);

  useEffect(() => {
    if (!viewer.blockedReason) void open(false);
  }, [viewer, open]);

  const [finishing, setFinishing] = useState(false);
  const locked = finishing && !blocked && !failure;
  const title = "Print review";
  return <StudioDialogModal isOpen size="lg" isDismissable={!locked} isKeyboardDismissDisabled={locked}
    onOpenChange={visible => { if (!visible && !locked) viewer.close(); }} dialogAriaLabel={title}>
    <StudioDialogHeader title={title} onClose={viewer.close} closeButtonDisabled={locked}
      description={<>{viewer.path}{snapshot && <span className="font-mono text-xs"> · {snapshot.source.revision.slice(0, 8)}</span>}</>}
      descriptionClassName="truncate" trailing={<span className="whitespace-nowrap rounded-full bg-sky-500/10 px-2.5 py-1 text-xs font-medium text-sky-800 dark:text-sky-200">Dry run</span>} />
    {blocked || failure ? (
      <StudioDialogBody><InlineNotice tone="warning" role="alert">{blocked || failure}</InlineNotice></StudioDialogBody>
    ) : loading ? (
      <StudioDialogBody><LoadingStatus>Checking the saved version…</LoadingStatus></StudioDialogBody>
    ) : snapshot ? (
      <Review viewer={viewer} snapshot={snapshot} onFinishing={setFinishing} />
    ) : <>
      <StudioDialogBody className="space-y-2 text-sm">
        <p>Connect Holoprint to this space to review models on <strong>{viewer.printer.id}</strong>.</p>
        <p>Connecting lets this space use the extension. Studio sends a saved model to the local station only when you prepare a dry run. No physical print can start.</p>
      </StudioDialogBody>
      <StudioDialogFooter divider padding="default" className="flex justify-end gap-2">
        <Button variant="ghost" onPress={viewer.close}>Cancel</Button>
        <Button variant="primary" onPress={() => void open(true)}>Connect Holoprint</Button>
      </StudioDialogFooter>
    </>}
  </StudioDialogModal>;
}

function Review({ viewer, snapshot, onFinishing }: {
  viewer: Props; snapshot: Snapshot; onFinishing: (value: boolean) => void;
}) {
  const [settings, setSettings] = useState(defaults);
  const [size, setSize] = useState<Dimensions | null>(null);
  const { progress, prepare, finish, stop } = usePrintReview(viewer, snapshot);
  const { receipt, phase, message } = progress;
  const active = phase !== "idle" && phase !== "stale";
  const finishing = phase === "finishing";
  const approved = receipt?.state === "approved";
  const done = receipt?.state === "completed";
  const { printer } = viewer;
  const fits = size && size.every((value, i) => value <= printer.bedMm[i] - (i < 2 ? 2 * printer.edgeClearanceMm : 0));
  const pending = phase === "checking" || receipt?.state === "preparing";
  useLayoutEffect(() => { onFinishing(finishing); }, [finishing, onFinishing]);
  useLayoutEffect(() => {
    if (active && !size) stop("The preview is no longer available. Reopen print review.");
  }, [active, size, stop]);

  function change(update: Partial<Settings>) {
    if (finishing) return;
    if (active || receipt || message) stop(active ? "Settings changed. Prepare a new dry run." : undefined);
    setSettings(previous => ({ ...previous, ...update }));
  }

  function cancel() {
    stop("Review stopped. Prepare a new dry run to continue.");
  }

  if (phase === "stale") return <>
    <StudioDialogBody><InlineNotice tone="warning" role="alert">{message}</InlineNotice></StudioDialogBody>
    <StudioDialogFooter divider padding="default" className="flex justify-end">
      <Button variant="primary" onPress={viewer.close}>Close review</Button>
    </StudioDialogFooter>
  </>;

  return <>
    <StudioDialogBody scrollable className="space-y-4 text-sm">
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            {printer.id} · {printer.material}
            {size && !finishing && <PerspectiveButton viewer={viewer} review={{ snapshot, settings }} />}
            {size && !finishing && <PlacementButton viewer={viewer}
              provided={{ saved: { bytes: snapshot.bytes, revision: snapshot.source.revision }, placement: settings }} />}
          </div>
          <span className={muted}>{printer.bedMm.join(" × ")} mm bed · {printer.nozzleMicrons / 1000} mm nozzle</span>
        </div>
        <BedPreview bytes={snapshot.bytes} scalePermille={settings.scalePermille}
          orientation={settings.orientation} onSize={setSize} />
        {size && !fits && <InlineNotice tone="warning" role="alert">
          Allow {printer.edgeClearanceMm} mm on each side and stay below {printer.bedMm[2]} mm tall. Reduce the scale or change orientation.
        </InlineNotice>}
      </div>
      <fieldset disabled={finishing} className="min-w-0 space-y-3">
        <legend className="sr-only">Dry-run settings</legend>
        <label className="flex items-center gap-3">
          Scale
          <input className="min-w-0 flex-1 accent-primary-600" type="range" min={10} max={300} step={1}
            aria-label="Print scale" value={settings.scalePermille / 10}
            onChange={event => change({ scalePermille: event.target.valueAsNumber * 10 })} />
          <span className="w-12 text-right tabular-nums">{settings.scalePermille / 10}%</span>
        </label>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="min-w-0 space-y-1">Orientation
            <Select native size="sm" aria-label="Orientation" value={settings.orientation}
              onChange={event => change({ orientation: event.target.value === "on-back" ? "on-back" : "upright" })}>
              <option value="upright">Upright</option><option value="on-back">On back</option>
            </Select>
          </label>
          <label className="min-w-0 space-y-1">Layer height
            <Select native size="sm" aria-label="Layer height" value={settings.layerMicrons}
              onChange={event => change({ layerMicrons: event.target.value === "150" ? 150 : 200 })}>
              <option value="200">0.20 mm</option><option value="150">0.15 mm</option>
            </Select>
          </label>
          <label className="min-w-0 space-y-1">Infill
            <Select native size="sm" aria-label="Infill" value={settings.infillPercent}
              onChange={event => change({ infillPercent: event.target.value === "25" ? 25 : 15 })}>
              <option value="15">15%</option><option value="25">25%</option>
            </Select>
          </label>
          <label className="min-w-0 space-y-1">Supports
            <Select native size="sm" aria-label="Supports" value={settings.supports ? "yes" : "no"}
              onChange={event => change({ supports: event.target.value === "yes" })}>
              <option value="no">Off</option><option value="yes">On</option>
            </Select>
          </label>
        </div>
      </fieldset>
      {pending ? <LoadingStatus>{phase === "checking" ? "Verifying the saved version…" : "Checking geometry and slicing…"}</LoadingStatus> :
        receipt ? <ReceiptSummary receipt={receipt} /> :
        message ? <InlineNotice tone="warning" role="status">{message}</InlineNotice> :
        <p className={muted}>Preparing sends the whole saved model and settings to the local station. It replaces any pending review there.</p>}
    </StudioDialogBody>
    <StudioDialogFooter divider padding="default" className="flex flex-wrap items-center justify-between gap-2">
      <span className={muted}>1 copy · Simulation only</span>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        {active && <Button variant="outline" isDisabled={finishing} onPress={cancel}>Cancel dry run</Button>}
        {approved && <Button variant="primary" isDisabled={!fits} isPending={finishing}
          onPress={() => void finish()}>Finish dry run</Button>}
        {!active && (done ? <Button variant="primary" onPress={viewer.close}>Done</Button> :
          <Button variant="primary" isDisabled={!size || !fits}
            onPress={() => { if (size && fits) void prepare(settings, size); }}>Prepare dry run</Button>)}
      </div>
    </StudioDialogFooter>
  </>;
}

function ReceiptSummary({ receipt }: { receipt: Receipt }) {
  const { state, manifest, digest } = receipt;
  if (state === "failed") return <InlineNotice tone="warning" role="alert">{receipt.error}</InlineNotice>;
  if (state === "rejected" || state === "expired" || state === "cancelled" || state === "invalidated") {
    return <InlineNotice tone="warning" role="status">Review {state}. Prepare a new dry run to continue.</InlineNotice>;
  }
  if (!manifest || !digest) return null;
  const { slice, mesh, source } = manifest;
  const complete = state === "completed";
  return <div className="space-y-2 rounded-xl bg-slate-500/[0.07] p-3">
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 font-medium">
      <span role="status">{complete ? "Dry run complete" : state === "approved" ? "Approved at station" : "Waiting for operator"}</span>
      <span className="tabular-nums">{slice.estimatedGrams} g · {slice.estimatedTime} · {slice.layers} layers</span>
    </div>
    <p className={muted}>{complete ? "The station discarded the slice. Nothing was printed." :
      state === "approved" ? "Finish to recheck this version and discard the simulated job." :
      "Check the estimates and decision code in the station terminal. Approve or reject there."}</p>
    {!complete && <p className={muted}>Decision code <code>{digest.slice(0, 12)}…{digest.slice(-8)}</code>
      {" · Expires "}<time>{new Date(receipt.expiresAt).toLocaleTimeString()}</time></p>}
    <details className={muted}>
      <summary className="cursor-pointer">Job details</summary>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {Object.entries({
          Version: source.revision, "Git blob": source.blobOid,
          Size: mesh.sizeMm.map(x => Number(x.toFixed(2))).join(" × ") + " mm",
          Slicer: slice.engine, "Model SHA-256": source.sha256, "Slice SHA-256": slice.sha256,
          "Job ID": receipt.jobId, "Decision SHA-256": digest,
        }).map(([key, value]) => <div key={key} className="contents">
          <dt>{key}</dt><dd className="select-all break-all font-mono">{value}</dd>
        </div>)}
      </dl>
    </details>
  </div>;
}
