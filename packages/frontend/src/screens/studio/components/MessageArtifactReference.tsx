import { CubeScan, Page, WebWindow } from "iconoir-react";
import { Button } from "../../../components/Button";
import { isRecord } from "../../../utils/isRecord";
import { useConversationFileOpener } from "../../../workspace/ConversationFileContext";
import { useConversationPreviewOpener } from "../../../workspace/ConversationPreviewContext";
import { isArtifactVersion, isSitePreviewId } from "../../../workspace/conversationSurfaces";
import { artifactVersionLabel, isArtifactPath } from "./composerArtifact";

/** Reopen the current resource. An earlier message is not a snapshot of its contents. */
export function MessageArtifactReference({ value, projectId }: { value: unknown; projectId?: string | null }) {
  const openFile = useConversationFileOpener();
  const previews = useConversationPreviewOpener();
  if (!projectId || !isRecord(value)) return null;
  const { kind, path, previewId, startLine } = value;
  const version = isArtifactVersion(value) ? artifactVersionLabel(value) : null;
  if (("revision" in value || "mapConfigPath" in value) && !version) return null;
  const file = (kind === "file" || kind === "model") && typeof path === "string" && isArtifactPath(path);
  const line = !version && kind === "file" && typeof startLine === "number" && Number.isSafeInteger(startLine) && startLine > 0
    ? startLine : undefined;
  const site = kind === "preview" && isSitePreviewId(previewId);
  if (!(file && openFile) && !(site && previews)) return null;
  const Icon = site ? WebWindow : kind === "model" ? CubeScan : Page;
  const label = file ? path + (line ? ` · Line ${line}` : "") : previews?.titleFor?.(String(previewId)) || "Site preview";
  return <div className="mb-1 min-w-0 max-w-full" onPointerDown={event => event.stopPropagation()}>
    <Button size="xs" variant="text" className="max-w-full"
      aria-label={version ? `Open current ${label} · ${version} used in this message` : `Open current ${label}`}
      onPress={() => {
        if (file) openFile?.({ path, projectId, line, returnTarget: "assistant" });
        else if (site) previews?.openPreview({ previewId, title: label });
      }}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-wrap gap-x-2 text-left">
        <span className="truncate">{label}</span>
        {version && <span className="tabular-nums">{version} · Open current</span>}
      </span>
    </Button>
  </div>;
}
