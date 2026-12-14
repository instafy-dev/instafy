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

  return <StudioDialogModal isOpen size="media" layout="media" dialogAriaLabel="Perspective"
    modalStyle={{ maxWidth: "68rem" }} onOpenChange={open => { if (!open) props.close(); }}>
    <StudioDialogHeader title="Perspective" onClose={props.close} descriptionClassName="truncate"
      description={<>{viewer.path}{saved && <span className="font-mono text-xs"> · {saved.revision.slice(0, 8)}</span>}</>} />
    <StudioDialogBody scrollable>
      {blocked || failure ? <InlineNotice tone="warning" role="alert">{blocked || failure}</InlineNotice>
        : saved ? <PerspectivePreview bytes={saved.bytes} placement={review?.settings} />
        : <LoadingStatus>Checking the saved version…</LoadingStatus>}
    </StudioDialogBody>
  </StudioDialogModal>;
}
