import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Text } from "../../../components/Text";
import { controllerClient } from "../../../sdk/instafy";
import {
  PAGE_LINK_MESSAGE,
  PAGE_PREVIEW_SANDBOX,
  PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS,
  buildPagePreview,
  pageFileCandidates,
  type PagePreview,
  type PagePreviewFile,
} from "./pagePreview";

const SCRIPTS_LEFT_OUT = "This page's scripts don't run in the phone app, so parts of it may be missing. Open Instafy in a browser to see all of it.";

/** Saves come in bursts, one event for each file: the page follows once they pause. */
const AFTER_SAVES_MS = 300;

function missingFilesLine(missing: readonly string[]): string {
  const [first] = missing;
  return missing.length === 1
    ? `A file this page uses can't be shown here: ${first}`
    : `${missing.length} files this page uses can't be shown here, such as ${first}`;
}

/**
 * A web page of the space as people will see it (docs/Previews.md, "A page's
 * own file"), in a frame with an origin of its own. It follows the text it is
 * given and the space's saves: after a turn that only changed the page's style
 * sheet, the page changes too.
 */
export function WorkspacePagePreview({
  projectId,
  runtimeId,
  path,
  html,
  title,
  onOpenFile,
}: {
  projectId: string;
  runtimeId: string | null;
  path: string;
  html: string;
  title: string;
  /** A link to another file of the space was pressed. */
  onOpenFile: (path: string) => void;
}) {
  const [shown, setShown] = useState<(PagePreview & { path: string }) | null>(null);
  const [saves, setSaves] = useState(0);
  /** The link last pressed, when its file could not be read: the person stays on the page they are on. */
  const [deadLink, setDeadLink] = useState<{ from: string; to: string } | null>(null);
  const runScripts = !Capacitor.isNativePlatform();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;

  const readFile = useCallback(
    async (file: string): Promise<PagePreviewFile | null> =>
      controllerClient.workspace.files.read({ projectId, path: file, runtimeId }),
    [projectId, runtimeId],
  );

  useEffect(() => {
    let timer: number | undefined;
    const saved = (event: Event) => {
      const changed = (event as CustomEvent<{ projectId?: string | null } | null>).detail?.projectId;
      if (changed && changed !== projectId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setSaves((count) => count + 1), AFTER_SAVES_MS);
    };
    window.addEventListener("instafy:workspace-commit", saved);
    window.addEventListener("instafy:workspace-change", saved);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("instafy:workspace-commit", saved);
      window.removeEventListener("instafy:workspace-change", saved);
    };
  }, [projectId]);

  useEffect(() => {
    let current = true;
    void buildPagePreview({ path, html, readFile, runScripts }).then((preview) => {
      // The same document again keeps the frame, and what the person did in it.
      if (current) setShown({ ...preview, path });
    });
    return () => {
      current = false;
    };
  }, [html, path, readFile, runScripts, saves]);

  useEffect(() => {
    let current = true;
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current?.contentWindow;
      if (!frame || event.source !== frame) return;
      const message = event.data as { type?: unknown; address?: unknown } | null;
      if (message?.type !== PAGE_LINK_MESSAGE || typeof message.address !== "string") return;
      // A press in the page counts as one here too: a page can't open files by itself.
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const [target] = pageFileCandidates(message.address.replace(/\/(?=[?#]|$)/u, "/index.html"), folder);
      if (!target || target === path) return;
      void readFile(target).catch(() => null).then((file) => {
        if (!current) return;
        setDeadLink(file ? null : { from: path, to: target });
        if (file) onOpenFileRef.current(target);
      });
    };
    window.addEventListener("message", onMessage);
    return () => {
      current = false;
      window.removeEventListener("message", onMessage);
    };
  }, [path, readFile]);

  if (!shown || shown.path !== path) {
    return (
      <div className="flex h-full items-center justify-center">
        <LoadingStatus>Opening the page…</LoadingStatus>
      </div>
    );
  }
  const note = deadLink?.from === path
    ? `That link's file can't be opened here: ${deadLink.to}`
    : shown.scriptsLeftOut ? SCRIPTS_LEFT_OUT : shown.missing.length > 0 ? missingFilesLine(shown.missing) : null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {note ? (
        <Text as="p" role="status" variant="caption" tone="muted" className="shrink-0 px-4 py-2" data-testid="page-preview-note">
          {note}
        </Text>
      ) : null}
      <iframe
        ref={frameRef}
        title={title}
        srcDoc={shown.srcDoc}
        sandbox={runScripts ? PAGE_PREVIEW_SANDBOX : PAGE_PREVIEW_SANDBOX_WITHOUT_SCRIPTS}
        allow="fullscreen; clipboard-write"
        referrerPolicy="no-referrer"
        // White, as a browser's own page is: a page without colors of its own expects it.
        className="min-h-0 w-full flex-1 border-0 bg-white"
        data-testid="page-preview-frame"
      />
    </div>
  );
}
