import { useId, useLayoutEffect, useRef, useState } from "react";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { Button } from "../../../components/Button";
import { Text } from "../../../components/Text";
import { controllerClient } from "../../../sdk/instafy";
import { generateUUID } from "../../../utils/uuid";
import { useWorkspaceAvailability } from "../../../workspace/WorkspaceAvailabilityProvider";
import type { FilesVersioning } from "./filesVersioning";
import { formatAttachmentSize } from "./useChatComposerAttachments";
import { describeSaveFailure } from "./versioningCopy";

// The hosted origin's per-blob limit. These are inputs for a space, separate
// from private chat attachments. Keep scripts, hidden files and settings out.
const MAX_BYTES = 20 * 1024 * 1024;
const FORMATS = new Set([
  "csv", "tsv", "geojson", "txt", "md", "pdf", "docx", "xlsx", "pptx",
  "png", "jpg", "jpeg", "webp", "gif", "avif", "heic", "tiff",
  "mp3", "m4a", "wav", "mp4", "mov", "webm",
  "glb", "usdz", "stl", "obj", "ply", "spz", "splat",
]);

function destination(file: File) {
  if (!file.size) return { error: "This file is empty. Choose another file." };
  if (file.size > MAX_BYTES) return { error: "Choose a file up to 20 MB." };
  const dot = file.name.lastIndexOf(".");
  const extension = file.name.slice(dot + 1).toLowerCase();
  if (dot < 1 || file.name.startsWith(".") || /[/\\]/.test(file.name) || !FORMATS.has(extension)) {
    return { error: "Unsupported file. Choose a document, dataset, media file or 3D asset." };
  }
  // The result also appears as an inline file reference in a message.
  const stem = file.name.slice(0, dot).normalize("NFC").slice(0, 48)
    .replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^[-_]+|[-_]+$/g, "");
  return { path: `uploads/${stem || "file"}-${generateUUID().slice(0, 8)}.${extension}` };
}

/** The parent keys the dialog by chat and withdraws access when its origin changes. */
export function ChatSpaceFileDialog({ projectId, versioning, onClose, onUse }: {
  projectId: string;
  versioning: FilesVersioning | null;
  onClose: () => void;
  onUse?: (path: string) => void;
}) {
  const { issue } = useWorkspaceAvailability();
  const informationId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<{ file: File; path?: string } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const [target] = useState({ projectId, originId: versioning?.originId });
  const available = !issue && onUse && projectId === target.projectId && versioning?.mode === "stateless" &&
    versioning.originId && versioning.originId === target.originId;
  const current = useRef<null | { onUse: (path: string) => void; onClose: () => void }>(null);
  useLayoutEffect(() => {
    current.current = available ? { onUse, onClose } : null;
    return () => { current.current = null; };
  });

  async function save() {
    if (!selected?.path || !current.current || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError("");
    const { file, path } = selected;
    try {
      const contents = await file.arrayBuffer().catch(() => null);
      if (!contents) {
        setError("Couldn’t read this file. Choose it again from your device.");
        return;
      }
      if (!current.current) return;
      const result = await controllerClient.workspace.save.changes({
        ...target, files: [{ path, bytes: new Uint8Array(contents), encoding: "binary" }], expected: { [path]: null },
      });
      if (!result.ok) {
        setError(describeSaveFailure({ mode: "stateless", error: result.error, label: path, operation: "create" }).message);
      } else if (!result.saved.includes(path)) {
        setError("Couldn’t confirm the save. Check the uploads folder in Files.");
      } else if (current.current) {
        const callbacks = current.current;
        callbacks.onUse(path);
        callbacks.onClose();
      } else {
        setSelected(null);
        setError("Saved to uploads. Open Files to use it when the space is available.");
      }
    } catch {
      setError("Couldn’t add the file. Check your connection and try again.");
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return <StudioDialogModal isOpen layout="editor" size="sm" dialogAriaLabel="Add file to space"
    dialogAriaDescribedBy={informationId} isDismissable={!saving} isKeyboardDismissDisabled={saving}
    onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <StudioDialogHeader title="Add file to space" wrapTitle />
    <StudioDialogBody scrollable className="space-y-3">
      <Text id={informationId}>
        Everyone with access to this space can see the file and its history, even if this chat is private.
        Saving adds the file path to your draft without sending it.
      </Text>
      <input type="file" ref={input} hidden disabled={!available || saving} onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file || pending.current || !current.current) return;
        const { path, error } = destination(file);
        setSelected({ file, path });
        setError(error ?? "");
      }} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" preset="inline" variant="outline" isDisabled={!available || saving}
          onPress={() => input.current?.click()}>{selected ? "Change file" : "Choose file"}</Button>
        <Text variant="caption" tone="muted">{selected ? formatAttachmentSize(selected.file.size) : "Up to 20 MB"}</Text>
      </div>
      {selected && <Text variant="bodyStrong" className="break-all" aria-live="polite"><bdi>{selected.file.name}</bdi></Text>}
      {!available && <Text role="alert" tone="warning">Saving is unavailable. Check your access and reopen this dialog.</Text>}
      {error && <Text role="alert" tone="danger" className="break-words">{error}</Text>}
    </StudioDialogBody>
    <StudioDialogFooter divider padding="default" className="flex flex-wrap justify-end gap-2">
      <Button type="button" preset="form" variant="ghost" onPress={onClose} isDisabled={saving}>Cancel</Button>
      <Button type="button" preset="form" variant="primary" onPress={save}
        isDisabled={!selected?.path || !available} isPending={saving} pendingLabel="beside">
        {saving ? "Saving…" : "Save to space"}
      </Button>
    </StudioDialogFooter>
  </StudioDialogModal>;
}
