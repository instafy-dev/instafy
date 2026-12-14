import { useEffect, useLayoutEffect, useRef, useState } from "react";
import QRCode from "react-qr-code";
import { capabilities } from "../../ar/nativeAR";
import { Button } from "../../components/Button";
import { InlineNotice } from "../../components/InlineNotice";
import { LoadingStatus } from "../../components/LoadingStatus";
import { StudioDialogBody, StudioDialogHeader } from "../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../components/aria/StudioModal";
import { buildNativeStudioDeepLink } from "../../native/nativeDeepLinks";
import { writeClipboardText } from "../../runtime/runtimeMenuShared";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import { PerspectiveScene } from "./PerspectiveScene";
import { placementHint } from "./placementCode";
import {
  openPlacement, PlacementSourceError, resolvePlacement, type PlacementReview, type Provided, type Size,
} from "./placementReview";

type Props = {
  viewer: SavedModelActionProps;
  request: Provided | string | null;
  conversation: string | null;
  close: () => void;
};

const muted = "text-xs leading-relaxed text-slate-600 dark:text-slate-300";
const center = { x: 0, y: 0, z: 600 };

export default function PlacementDialog(props: Props) {
  const [{ viewer, conversation }] = useState(props);
  const [request, setRequest] = useState(props.request);
  const [review, setReview] = useState<PlacementReview>();
  const [size, setSize] = useState<Size | null>(null);
  const [canPlace, setCanPlace] = useState<boolean>();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const session = useRef<AbortController | null>(null);
  const incoming = typeof request === "string";
  const changed = viewer.blobOid !== props.viewer.blobOid ||
    viewer.history?.liveBlobOid !== props.viewer.history?.liveBlobOid || conversation !== props.conversation;
  const blocked = props.viewer.blockedReason ?? (changed ? "The selection changed. Reopen this preview." : null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    session.current = controller;
    setBusy(false);
    setReview(undefined);
    setSize(null);
    setCopied(false);
    setLink(null);
    setNotice("");
    setFailure(blocked ?? "");
    if (blocked) return () => controller.abort();
    void capabilities().then(status => { if (!signal.aborted) setCanPlace(status.preview); });
    void resolvePlacement(viewer, request, signal).then(async ready => {
      if (signal.aborted) return;
      setReview(ready);
      if (conversation && !incoming) {
        const hint = await placementHint(ready.text, viewer, conversation).catch(() => null);
        if (hint && !signal.aborted) setLink(buildNativeStudioDeepLink({
          projectId: viewer.projectId, conversationControllerId: conversation, panel: "chat",
        }) + "#model-placement=" + hint);
      }
    }).catch(() => {
      if (!signal.aborted) setFailure(incoming
        ? "This code expired or doesn’t match the saved model. Open the same file and get a new code."
        : "Couldn’t verify this saved model. Reopen it and try again.");
    });
    return () => controller.abort();
  }, [blocked, viewer, request, incoming, conversation]);

  useEffect(() => {
    if (!review) return;
    const expiration = window.setTimeout(() => {
      session.current?.abort();
      setBusy(false);
      setReview(undefined);
      setFailure("This preview expired. Reopen the model or use a new code.");
    }, Math.max(0, review.code.expiresAt - Date.now()));
    return () => window.clearTimeout(expiration);
  }, [review]);

  async function launch() {
    const signal = session.current?.signal;
    if (!review || !size || !canPlace || busy || !signal || signal.aborted) return;
    setBusy(true);
    setNotice("");
    try {
      await openPlacement(viewer, review, size, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof PlacementSourceError) {
        setReview(undefined);
        setFailure(error.message);
      } else {
        setNotice("Couldn’t open AR. Check camera access and the 12 MiB preview limit.");
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  const placement = review?.code.placement;
  const title = "Preview at scale";

  return <StudioDialogModal isOpen size="lg" layout="editor" dialogAriaLabel={title}
    onOpenChange={open => { if (!open) props.close(); }}>
    <StudioDialogHeader title={title} onClose={props.close} descriptionClassName="truncate"
      description={<>{viewer.path}{review && <span className="font-mono text-xs"> · {review.saved.revision.slice(0, 8)}</span>}</>} />
    <StudioDialogBody scrollable className="space-y-4 text-sm">
      {blocked || failure ? <InlineNotice tone="warning" role="alert">{blocked || failure}</InlineNotice>
        : !review || !placement || canPlace === undefined ? <LoadingStatus>Checking the saved version…</LoadingStatus>
        : <>
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_15rem]">
            <div className="min-w-0 space-y-2">
              <div className="relative h-[clamp(10rem,30dvh,18rem)] overflow-hidden rounded-xl bg-slate-100">
                <PerspectiveScene bytes={review.saved.bytes} eye={center} mmPerPixel={null}
                  orientation={placement.orientation} scalePermille={placement.scalePermille} onSize={setSize} />
              </div>
              {size && <div>
                <p className="font-medium tabular-nums">
                  {[size.width, size.depth, size.height].map(n => Number(n.toFixed(2))).join(" × ")} mm
                </p>
                <p className={muted}>Width × depth × height · {placement.scalePermille / 10}% · {placement.orientation === "upright" ? "Upright" : "On back"}</p>
              </div>}
            </div>
            <div className="space-y-3">
              {canPlace ? <>
                <p className="font-medium">Place at actual size</p>
                <p className={muted}>Check the revision and dimensions. Your phone may ask for camera access when you open AR.</p>
                <Button isDisabled={!size} isPending={busy} variant="primary" onPress={() => void launch()}>View at scale in AR</Button>
              </> : !incoming ? <>
                <p className="font-medium">Open on your phone</p>
                {link && <div className="mx-auto w-fit rounded-xl bg-white p-3" data-testid="model-placement-qr">
                  <QRCode title="Open this preview in Instafy" value={link} size={188} />
                </div>}
                <p className={muted}>{link && "Keep this tab open and scan to preview on your phone. "}On the same saved file, choose AR and paste the code if needed.</p>
                <Button size="sm" variant="outline" isDisabled={!size} onPress={() => {
                  void writeClipboardText(review.text).then(() => setCopied(true))
                    .catch(() => setNotice("Couldn’t copy the code. Check clipboard access."));
                }}>{copied ? "Code copied" : "Copy preview code"}</Button>
              </> : <p>Use a supported phone running the Instafy app to place this model.</p>}
              <p className={muted}>The image fits this screen. Only AR uses physical scale. Previewing never approves a print.</p>
            </div>
          </div>
          {notice && <InlineNotice tone="warning" role="alert">{notice}</InlineNotice>}
          <p className={muted}>Preview valid until {new Date(review.code.expiresAt).toLocaleTimeString()}. Changes to print settings require a new code.</p>
        </>}
      {!props.request && !blocked && !busy && viewer.history && <details>
        <summary className="cursor-pointer font-medium">Use a preview code</summary>
        <form className="mt-2 flex gap-2" onSubmit={event => {
          event.preventDefault();
          if (!draft.trim()) return;
          setRequest(draft.trim());
          setDraft("");
        }}>
          <input type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} aria-label="Preview code"
            className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1 font-mono text-sm dark:border-slate-600"
            value={draft} maxLength={160} onChange={event => setDraft(event.currentTarget.value)} />
          <Button type="submit" size="sm" variant="outline" isDisabled={!draft.trim()}>Check code</Button>
        </form>
      </details>}
    </StudioDialogBody>
  </StudioDialogModal>;
}
