import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CubeScan } from "iconoir-react";
import type { ModelFormat } from "../../../ar/modelFile";
import { capabilities, previewFormat } from "../../../ar/nativeAR";
import { Button } from "../../../components/Button";
import { useConversationFileOpener } from "../../../workspace/ConversationFileContext";
import { useRuntime } from "../../../runtime/useRuntime";
import { controllerClient } from "../../../sdk/instafy";
import { useWorkspaceVersioningForProject } from "../../../workspace/useActiveWorkspaceVersioning";
import { isVersionedFilesMode } from "./filesVersioning";
import { ARTIFACT_ICON, ChatArtifactChevron, fileReferenceClass } from "./ChatArtifactCard";

interface ModelReferenceProps {
  format: ModelFormat;
  path: string;
  changeChip?: { label: string; className: string; testId: string };
  row?: boolean;
  previewProjectId?: string | null;
  onOpen: () => void;
}

// Binary models never use the text chip's hover or long-press file reader.
export function ChatModelReference({
  format, path, changeChip, row = false, previewProjectId, onOpen,
}: ModelReferenceProps) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!previewProjectId || (format !== "glb" && format !== previewFormat())) return;
    let active = true;
    void capabilities().then(status => {
      if (active) setAvailable(status.preview);
    });
    return () => { active = false; };
  }, [format, previewProjectId]);

  // Only a reference in running text needs to supply the surrounding line's baseline.
  const inline = !row && !changeChip;
  return <span className={row ? "flex min-w-0 flex-wrap items-center" : "inline-flex max-w-full flex-wrap items-baseline gap-1 align-baseline"}
    onPointerDown={event => event.stopPropagation()}>
    <button type="button" className={changeChip?.className ?? fileReferenceClass(row, true)} title={path}
      aria-label={format === "glb" ? `Open ${path} in 3D` : `Open ${path}`}
      data-testid={changeChip?.testId} data-workspace-path={path} onClick={onOpen}>
      <CubeScan className={row ? ARTIFACT_ICON : "size-3.5 shrink-0"} aria-hidden="true" />
      <span className={inline ? "truncate self-baseline" : "truncate"}>{changeChip?.label ?? path}</span>
      {row && <ChatArtifactChevron />}
    </button>
    {previewProjectId && available &&
      <span className={row ? "flex w-full flex-wrap gap-1 px-3 pb-2" : "contents"}>
        <PreviewAction projectId={previewProjectId} path={path} format={format} />
      </span>}
  </span>;
}

function PreviewAction({ projectId, path, format }: { projectId: string; path: string; format: ModelFormat }) {
  const openFile = useConversationFileOpener();
  const { effectiveRuntimeId } = useRuntime();
  const versioning = useWorkspaceVersioningForProject({ projectId });
  const versioned = isVersionedFilesMode(versioning);
  const originId = versioning.originId;
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");

  // A grant can finish after a space switch, even after switching back.
  useLayoutEffect(() => {
    setState("idle");
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [projectId, path, versioned, originId, effectiveRuntimeId]);

  async function preview() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState("loading");
    try {
      const url = await controllerClient.workspace.files.getRawUrl(
        versioned ? { projectId, path, routing: "default", originId }
          : { projectId, path, runtimeId: effectiveRuntimeId ?? null },
      );
      if (controller.signal.aborted) return;
      if (!url) throw new Error("Missing model.");
      const { previewWorkspaceModel } = await import("../../../ar/modelPreview");
      if (controller.signal.aborted) return;
      await previewWorkspaceModel(url, format, controller.signal);
      if (!controller.signal.aborted) {
        setState("idle");
        // Returning from the native viewer selects its file for a follow-up.
        // This says nothing about whether placement succeeded.
        openFile?.({ path, projectId, returnTarget: "assistant" }, "chat");
      }
    } catch {
      if (!controller.signal.aborted) setState("error");
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return <>
    <Button size="sm" variant="primary" isDisabled={state === "loading"} onPress={() => void preview()}>
      {state === "loading" ? "Opening…" : "View in AR"}
    </Button>
    {state === "error" && <span role="alert" className="basis-full whitespace-normal text-xs">
      Could not open AR. Check file and camera access.
      {format === "glb" && " Tap the filename to view in 3D."}
    </span>}
  </>;
}
