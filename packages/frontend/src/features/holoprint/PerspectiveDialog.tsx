import { useEffect, useState, type ComponentProps } from "react";
import { InlineNotice } from "../../components/InlineNotice";
import { LoadingStatus } from "../../components/LoadingStatus";
import { StudioDialogBody, StudioDialogHeader } from "../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../components/aria/StudioModal";
import type { SavedModelActionProps } from "../frontendFeatureModule";
import type { PerspectiveButton } from "./PerspectiveAction";
import { PerspectivePreview } from "./PerspectivePreview";

type Props = ComponentProps<typeof PerspectiveButton> & { close: () => void };
type Saved = Awaited<ReturnType<SavedModelActionProps["readSaved"]>>;

export default function PerspectiveDialog(props: Props) {
  // Pin the chosen revision and placement at open, including History's left side.
  // Never resume the camera after a blocked or changed model becomes available.
  const [{ viewer, review }] = useState(props);
  const [saved, setSaved] = useState<Saved>();
  const [capturing, setCapturing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const blocked = props.viewer.blockedReason ?? (props.viewer.blobOid !== viewer.blobOid
    ? "The model changed. Reopen Perspective." : null);

  useEffect(() => {
    if (blocked || failure) {
      setFailure(blocked ?? failure);
      setSaved(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      if (!review) return viewer.readSaved(signal);
      // A review already has immutable bytes. Recheck access and its live
      // source, then use the exact snapshot the user is about to review.
      await viewer.verifySaved(signal);
      return { bytes: review.snapshot.bytes, revision: review.snapshot.source.revision };
    }
    void read().then(file => {
      if (!signal.aborted) setSaved(file);
    }).catch(() => {
      if (!signal.aborted) setFailure("Couldn’t verify this saved model. Reopen it and try again.");
    });
    return () => controller.abort();
  }, [blocked, failure, viewer, review]);

  // A direct workspace save can bypass the editor's live notifications.
  // Only watch while camera access is pending or active. Reuse the pinned
  // viewer's access and live blob check, including for a historical preview.
  useEffect(() => {
    if (!capturing || blocked || failure || !saved) return;
    const request = new AbortController();
    const { signal } = request;
    let timer: number;
    const invalidate = () => {
      if (signal.aborted) return;
      request.abort();
      setFailure("The model changed or its saved version couldn’t be verified. Reopen Perspective.");
    };
    async function check() {
      timer = window.setTimeout(invalidate, 12_000);
      try {
        await viewer.verifySaved(signal);
        window.clearTimeout(timer);
        if (!signal.aborted) timer = window.setTimeout(check, 6_000);
      } catch {
        invalidate();
      }
    }
    void check();
    return () => {
      request.abort();
      window.clearTimeout(timer);
    };
  }, [capturing, blocked, failure, saved, viewer]);

  return <StudioDialogModal isOpen size="media" layout="media" dialogAriaLabel="Perspective"
    modalStyle={{ maxWidth: "68rem" }} onOpenChange={open => { if (!open) props.close(); }}>
    <StudioDialogHeader title="Perspective" onClose={props.close} descriptionClassName="truncate"
      description={<>{viewer.path}{saved && <span className="font-mono text-xs"> · {saved.revision.slice(0, 8)}</span>}</>} />
    <StudioDialogBody scrollable>
      {blocked || failure ? <InlineNotice tone="warning" role="alert">{blocked || failure}</InlineNotice>
        : saved ? <PerspectivePreview bytes={saved.bytes} placement={review?.settings} onCapture={setCapturing} />
        : <LoadingStatus>Checking the saved version…</LoadingStatus>}
    </StudioDialogBody>
  </StudioDialogModal>;
}
