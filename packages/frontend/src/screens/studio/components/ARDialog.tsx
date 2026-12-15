import { lazy, Suspense, useCallback, useState } from "react";
import type { ARWorkspaceProps } from "../../../ar/ARWorkspace";
import { StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { Button } from "../../../components/Button";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { useRuntime } from "../../../runtime/useRuntime";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import { saveARCopy } from "./arWorkspaceSave";
import { isVersionedFilesMode, type FilesVersioning } from "./filesVersioning";

const ARWorkspace = lazy(() => import("../../../ar/ARWorkspace"));

export function ARDialog({ description, onClose, saveCopy, ...workspace }: {
  description: string;
  onClose: () => void;
} & Pick<ARWorkspaceProps, "saveCopy" | "onExitPhotoScan" | "onUseSavedCopy">) {
  const [protectedView, setProtectedView] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const protect = useCallback((value: boolean) => {
    setProtectedView(value);
    if (!value) setConfirm(false);
  }, []);
  const title = workspace.onExitPhotoScan ? "Scan from photos" : "3D & AR";
  const close = () => {
    if (saving) return;
    if (protectedView) setConfirm(true);
    else onClose();
  };
  return <StudioDialogModal isOpen isDismissable={!saving} onOpenChange={open => { if (!open) close(); }}
    className="h-[100dvh] min-h-0 overflow-hidden"
    modalClassName="min-h-0 max-h-full w-full max-w-2xl overflow-y-auto overscroll-contain"
    dialogAriaLabel={title}>
    <StudioDialogHeader title={title} description={description} onClose={close} />
    {confirm && protectedView && <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
      <span className="grow">Discard unsaved work?</span>
      <Button size="sm" variant="outline" onPress={() => setConfirm(false)}>Keep editing</Button>
      <Button size="sm" variant="danger" onPress={onClose}>Discard and close</Button>
    </div>}
    <Suspense fallback={<LoadingStatus>Loading 3D tools…</LoadingStatus>}>
      <ARWorkspace {...workspace} confirmingClose={confirm} onViewProtectionChange={protect}
        saveCopy={saveCopy && (async (format, bytes) => {
          setConfirm(false);
          setSaving(true);
          try { return await saveCopy(format, bytes); }
          finally { setSaving(false); }
        })} />
    </Suspense>
  </StudioDialogModal>;
}

/** A chat scan always saves a new versioned file in this space. Never use
 * a runtime fallback when the chosen origin becomes unavailable. */
export function ChatScanDialog({ projectId, versioning, onClose, onUse }: {
  projectId: string;
  versioning: FilesVersioning | null;
  onClose: () => void;
  onUse?: (path: string) => void;
}) {
  const { desktopOrigin } = useRuntime();
  const { issue } = useWorkspaceAvailability();
  const available = !issue && desktopOrigin?.endpoint && desktopOrigin.presence?.status !== "offline" &&
    versioning && isVersionedFilesMode(versioning) && versioning.originId;
  return <ARDialog description={!available ? "Space files are unavailable. You can still build and download the model."
    : onUse ? "New model in space files"
    : "Your current work will stay open. Save the scan and open it from Files when you’re ready."}
    onClose={onClose} onExitPhotoScan={onClose}
    saveCopy={available && versioning ? (format, bytes) =>
      saveARCopy({ projectId, runtimeId: null, versioning, directory: "", photoScan: true }, format, bytes) : undefined}
    onUseSavedCopy={available && onUse ? path => {
      onUse(path);
      onClose();
    } : undefined} />;
}
