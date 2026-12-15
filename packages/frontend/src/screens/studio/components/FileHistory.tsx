import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Clock, Map as MapIcon } from "iconoir-react";
import { FileHistoryOpenContext } from "./fileHistoryOpen";
import { SavedModelActions, savedModelPaths, type ModelTabs } from "./SavedModelActions";
import { Button, IconButton } from "../../../components/Button";
import { InlineNotice } from "../../../components/InlineNotice";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { useStatus } from "../../../status/useStatus";
import type { CodeFile } from "../../../types";
import type { ArtifactVersion } from "../../../workspace/conversationSurfaces";
import { isFileBufferDirty, sameSavedBufferIds, savedBufferIds } from "./filesVersioning";
import type { ModelEditorState } from "../../../ar/ARWorkspace";
import type { RestoreFileRequest, RestoreModelRequest } from "./useFilesPanelSave";
import { readModelVersion, readSavedModelSnapshot, type FileVersionModel } from "./modelVersionHistory";
import { readMapVersion, type FileVersionMap } from "./mapVersionHistory";
import { mapRestoreProblem, restoreMap } from "./mapRestore";
import {
  listFileVersions, readFileVersion, type FileHistoryScope, type FileVersion, type FileVersionText,
} from "./fileVersionHistory";

const ModelVersionPreview = lazy(() => import("../../../ar/ModelVersionPreview"));
const MapVersionPreview = lazy(() => import("./MapVersionPreview"));

export type UseFileVersion = (path: string, version: ArtifactVersion) => void;

type FileHistoryProps = {
  projectId: string;
  originId: string;
  compact: boolean;
  readOnly: boolean;
  saving: boolean;
  onUseVersion?: UseFileVersion;
} & ({
  kind: "document";
  file: CodeFile;
  restore: (request: RestoreFileRequest) => Promise<string | null>;
} | {
  kind: "model";
  file: ModelEditorState & { path: string };
  modelTabs?: ModelTabs;
  changed?: boolean;
  onViewing?: (open: boolean) => void;
  restore: (request: RestoreModelRequest) => Promise<string | null>;
  reload: (version: FileVersionModel) => void;
} | {
  kind: "map";
  file: { path: string; blobOid?: never };
  atomic: boolean;
  buffers: readonly CodeFile[];
  onRestored: (base: FileVersionMap, selected: FileVersionMap, rev: string) => void;
});

export function FileHistory(props: FileHistoryProps) {
  const [open, setOpen] = useState(false);
  const Action = props.compact ? IconButton : Button;
  const map = props.kind === "map";
  const label = map ? "Map history" : "Version history";
  const Icon = map ? MapIcon : Clock;
  return (
    <>
      <Action variant="ghost" size="sm" onPress={() => setOpen(true)} aria-label={label}
        title={label} data-testid={map ? "map-version-history" : "file-version-history"}>
        <Icon className="h-4 w-4" aria-hidden="true" />
        {!props.compact && (map ? label : "History")}
      </Action>
      {open && <FileHistoryDialog {...props} close={() => setOpen(false)} />}
    </>
  );
}

function useFileVersions(scope: FileHistoryScope) {
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [page, setPage] = useState({ skip: 0 });
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError(false);
    void listFileVersions(scope, page.skip, signal).then(result => {
      if (signal.aborted) return;
      // A newer commit can advance the beginning of the next page.
      setVersions(previous => {
        const seen = new Set(previous.map(version => version.commit));
        return [...previous, ...result.versions.filter(version => !seen.has(version.commit))];
      });
      setNext(result.nextSkip);
      setLoading(false);
    }, () => {
      if (signal.aborted) return;
      setError(true);
      setLoading(false);
    });
    return () => controller.abort();
  }, [scope, page]);
  return { versions, loading, error, next, load: () => setPage({ skip: error ? page.skip : next ?? 0 }) };
}

type SavedVersion = FileVersionText | FileVersionModel | FileVersionMap;
type Comparison = { source: SavedVersion; other: SavedVersion | null; mapBase?: FileVersionMap };

function useComparison(scope: FileHistoryScope, kind: FileHistoryProps["kind"], source?: string, other?: string, latest?: string) {
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    const { signal } = controller;
    const get = (commit: string) => {
      if (kind === "map") return readMapVersion(scope, commit, signal);
      if (kind === "model") return readModelVersion(scope, commit, signal);
      return readFileVersion(scope, commit);
    };
    setComparison(null);
    setFailure(null);
    async function read(commit: string) {
      const first = await get(commit);
      if (signal.aborted) return;
      const second = other ? await get(other) : null;
      if (signal.aborted) return;
      // Pin the latest map in this dialog, even when comparing two older
      // versions. Never substitute a newer, unseen base at confirmation.
      let mapBase: FileVersionMap | undefined;
      if (kind === "map" && latest) {
        if ("features" in first && first.rev === latest) mapBase = first;
        else if (second && "features" in second && second.rev === latest) mapBase = second;
        else mapBase = await readMapVersion(scope, latest, signal).catch(() => undefined);
      }
      if (!signal.aborted) setComparison({ source: first, other: second, mapBase });
    }
    void read(source).catch(error => {
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : "Couldn’t open this version.");
    });
    return () => controller.abort();
  }, [scope, kind, source, other, latest, attempt]);
  // Never show or restore the previous response under a newly selected label.
  const current = comparison?.source.rev === source && comparison?.other?.rev === other ? comparison : null;
  return { current, failure, retry: () => setAttempt(n => n + 1) };
}

function versionLabel(version: FileVersion) {
  const time = new Date(version.committedAt);
  const date = Number.isFinite(time.getTime()) ? time.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }) : "";
  return [date, version.subject, version.shortCommit].filter(Boolean).join(" · ");
}

// A copy is a separate file. Keep its saved bytes pinned while the user
// changes the left-hand revision. Never offer it as a restore or chat target.
function ComparedModel({ projectId, originId, path, framingRadius, onReady }: FileHistoryScope & {
  framingRadius: number;
  onReady: (radius: number | null) => void;
}) {
  const [file, setFile] = useState<FileVersionModel | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readSavedModelSnapshot({ projectId, originId, path }, signal).then(result => {
      if (!signal.aborted) setFile(result);
    }, () => {
      if (!signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [projectId, originId, path, attempt]);
  if (failed) return (
    <InlineNotice role="alert" tone="danger" actions={<Button variant="ghost" size="sm" onPress={() => {
      setFailed(false);
      setAttempt(n => n + 1);
    }}>Try again</Button>}>
      Couldn’t verify this saved model. Check that the file is still available.
    </InlineNotice>
  );
  if (!file) return <LoadingStatus>Opening model…</LoadingStatus>;
  return (
    <Suspense fallback={<LoadingStatus>Opening model…</LoadingStatus>}>
      <ModelVersionPreview bytes={file.bytes} label="Compare with" framingRadius={framingRadius} onReady={onReady} />
      <ModelCaption path={path} rev={file.rev} />
    </Suspense>
  );
}

function ModelCaption({ path, rev }: { path: string; rev: string }) {
  return <Text variant="caption" tone="muted" className="[overflow-wrap:anywhere]">{path} · {rev.slice(0, 8)}</Text>;
}

// Mark the span between the common leading and trailing lines. Keep long
// documents as three text nodes, with no quadratic diff or per-line DOM.
function highlightedText(text: string, other: string | undefined, source: boolean) {
  if (!text) return <Text tone="muted" variant="bodyCompact">Empty file</Text>;
  if (other === undefined || text === other) return text;
  let start = 0;
  let end = text.length;
  let j = other.length;
  while (start < end && text[start] === other[start]) start++;
  while (end > start && j > start && text[end - 1] === other[j - 1]) {
    end--;
    j--;
  }
  if (start === end) return text;
  start = start ? text.lastIndexOf("\n", start - 1) + 1 : 0;
  const lineEnd = text.indexOf("\n", end - 1);
  end = lineEnd === -1 ? text.length : lineEnd + 1;
  return <>{text.slice(0, start)}<mark className={source
    ? "bg-amber-100 text-inherit dark:bg-amber-500/20"
    : "bg-emerald-100 text-inherit dark:bg-emerald-500/20"}>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

function FileHistoryDialog(props: FileHistoryProps & { close: () => void }) {
  const { projectId, originId, file, readOnly, saving, close } = props;
  // The keyed toolbar unmounts the entire comparison on a file or space switch.
  const [snapshot] = useState(file);
  const onViewing = props.kind === "model" ? props.onViewing : undefined;
  const reportHistory = useContext(FileHistoryOpenContext);
  useLayoutEffect(() => {
    reportHistory?.(true);
    return () => reportHistory?.(false);
  }, [reportHistory]);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    onViewing?.(true);
    return () => {
      mounted.current = false;
      onViewing?.(false);
    };
  }, [onViewing]);
  const map = props.kind === "map";
  const title = map ? "Map history" : "Version history";
  const scope = useMemo<FileHistoryScope>(() => ({
    projectId, originId, path: snapshot.path, ...(map ? { kind: "map" as const } : {}),
  }), [projectId, originId, snapshot, map]);
  const { showStatus } = useStatus();
  const { versions, loading, error, next, load } = useFileVersions(scope);
  const tabs = props.kind === "model" ? props.modelTabs : undefined;
  const paths = tabs?.files.some(item => item.path === snapshot.path)
    ? savedModelPaths(tabs.files, tabs.dirtyFiles).filter(path => path !== snapshot.path) : [];
  // Only infer a pair at open time. Never silently substitute a different
  // model when a tab closes, becomes dirty or a new tab appears.
  const [initialPair] = useState(() => paths.length === 1 ? paths[0] : null);
  const [selection, setSelection] = useState<{ source: string; other?: string; path?: string } | null>(null);
  const source = selection?.source ?? versions[1]?.commit ?? versions[0]?.commit;
  const requestedPath = selection ? selection.path : versions.length === 1 ? initialPair : null;
  const otherPath = requestedPath && paths.includes(requestedPath) ? requestedPath : null;
  // A tab that comes back under the same name can contain a newer model.
  // Require a fresh choice instead of reopening it under the old selection.
  if (source && requestedPath && !otherPath) setSelection({ source });
  const other = selection ? selection.other : versions.length > 1 ? versions[0].commit : undefined;
  const { current, failure, retry } = useComparison(scope, props.kind, source, other, versions[0]?.commit);
  const [sourceRadius, setSourceRadius] = useState<number | null>(null);
  const [otherRadius, setOtherRadius] = useState<number | null>(null);
  const framingRadius = Math.max(sourceRadius ?? 0, otherRadius ?? 0);
  const [pendingRevision, setPendingRevision] = useState<string | null>(null);
  const confirming = pendingRevision !== null && pendingRevision === current?.source.rev;
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const documentChanged = props.kind === "document" && "generated" in snapshot &&
    !sameSavedBufferIds(savedBufferIds(snapshot), savedBufferIds(props.file));
  const mapBase = current?.mapBase;
  const selectedMap = current && "features" in current.source ? current.source : null;
  // A saved reference is independent of the live buffer and the right to write.
  const canReference = !failure && !restoring && (props.kind === "model" ? !!sourceRadius :
    map ? selectedMap?.warnings.length === 0 : true);
  const showRestore = !otherPath && !readOnly && (!map || props.atomic);
  const blocked = readOnly ? "This file is read-only." :
    props.kind === "map" ? !props.atomic ? "You can compare maps here. Restoring requires a space that saves all map files together." :
      mapBase && selectedMap ? mapRestoreProblem(scope, mapBase, selectedMap, props.buffers) :
        "Couldn’t verify the latest map. Reopen history to try again." :
    props.kind === "document" && isFileBufferDirty(props.file) ?
      "Save your edits before restoring. This comparison shows saved versions only." :
    props.kind === "model" && props.file.dirty ?
      "Keep your adjustments with Save copy, then reset scale and rotation and clear the note before restoring." :
    props.kind === "model" && props.file.busy ? "Wait for the current model operation to finish." :
    props.kind === "model" && props.changed ? "A new model is available. Close history to update the viewer." :
    documentChanged || snapshot.blobOid !== file.blobOid ? "The open file has changed. Reopen history to compare it again." :
    !snapshot.blobOid ? "Reopen the file to check its saved version before restoring." :
    props.kind === "model" && (!sourceRadius || (other && !otherRadius)) ?
      "Wait for the model previews before restoring." :
    current?.source.blobOid === snapshot.blobOid ? "This version already matches the open file." : null;

  const ready = useRef(false);
  useLayoutEffect(() => {
    ready.current = !blocked && !!current && confirming;
  }, [blocked, current, confirming]);

  async function apply() {
    if (!current || !showRestore || blocked || saving || restoring || !confirming) return;
    setRestoring(true);
    try {
      const chosen = current.source;
      let message: string | null;
      if (props.kind === "map" && props.atomic && mapBase && selectedMap) {
        message = await restoreMap(scope, mapBase, selectedMap, props.buffers, props.onRestored);
      } else if (props.kind === "model" && "bytes" in chosen && snapshot.blobOid) {
        const isCurrent = () => mounted.current && ready.current;
        message = await props.restore({ ...scope, ...chosen, expectedBlobOid: snapshot.blobOid, isCurrent });
        if (!message && isCurrent()) props.reload(chosen);
      } else if (props.kind === "document" && "text" in chosen && "generated" in snapshot) {
        message = await props.restore({ projectId, file: snapshot, ...chosen });
      } else {
        message = "Reopen history to check this file again.";
      }
      if (!mounted.current) return;
      if (message) {
        setRestoreError(message);
        return;
      }
      close();
      showStatus(map ? "Map restored. Check Map history for the saved version." :
        "Version restored. Your previous version is in History.", "success", 4500);
    } catch {
      setRestoreError("Couldn’t confirm the restore. Check History before trying again.");
    } finally {
      setRestoring(false);
      setPendingRevision(null);
    }
  }

  function pane(isSource: boolean) {
    const label = isSource ? "Selected version" : "Compare with";
    const copy = !isSource && otherPath;
    const version = isSource ? source : copy ? "file:" + copy : other;
    if (!version && (isSource || (!paths.length && versions.length < 2))) return null;
    const value = isSource ? current?.source : current?.other;
    const opposite = isSource ? current?.other : current?.source;
    return (
      <section className="flex min-w-0 flex-col gap-2" aria-label={label}>
        <Text variant="captionStrong" tone="muted">{label}</Text>
        <Select native size="sm" aria-label={label} value={version ?? ""}
          disabled={restoring || (versions.length < 2 && (isSource || !paths.length))}
          onChange={event => {
            if (!source) return;
            const commit = event.target.value;
            if (!isSource && commit.startsWith("file:")) {
              const path = commit.slice(5);
              if (!paths.includes(path)) return;
              setSelection({ source, path });
            } else if (isSource) {
              setSelection({ source: commit, other: commit === other ? source : other, path: otherPath ?? undefined });
            } else {
              // Choosing the opposite save swaps the two versions.
              setSelection({ source: commit === source && other ? other : source, other: commit || undefined });
            }
            setPendingRevision(null);
            setRestoreError(null);
          }}>
          {!isSource && (paths.length > 0 || !version) && <option value="">Choose…</option>}
          {(isSource || versions.length > 1) && versions.map((item, index) => (
            <option key={item.commit} value={item.commit} disabled={!isSource && !other && item.commit === source}>
              {paths.length && versions.length === 1 ? "Latest save" : (index === 0 ? "Latest · " : "") + versionLabel(item)}
            </option>
          ))}
          {!isSource && paths.length > 0 && <optgroup label="Open models">
            {paths.map(path => <option key={path} value={"file:" + path}>{path}</option>)}
          </optgroup>}
        </Select>
        {!version && <Text variant="bodyCompact" tone="muted">
          Choose another saved model to compare at the same scale.
        </Text>}
        {copy ? (
          <ComparedModel key={JSON.stringify([projectId, originId, tabs?.conversationId, copy])}
            projectId={projectId} originId={originId} path={copy} framingRadius={framingRadius} onReady={setOtherRadius} />
        ) : value && ("features" in value ? (
          <Suspense fallback={<LoadingStatus>Opening map…</LoadingStatus>}>
            <MapVersionPreview key={version} version={value} label={label}
              opposite={opposite && "features" in opposite ? opposite : null} />
          </Suspense>
        ) : "bytes" in value ? (
          <Suspense fallback={<LoadingStatus>Opening model…</LoadingStatus>}>
            <ModelVersionPreview key={version} bytes={value.bytes} label={label} framingRadius={framingRadius}
              onReady={isSource ? setSourceRadius : setOtherRadius} />
            {isSource && otherPath && <ModelCaption path={snapshot.path} rev={value.rev} />}
          </Suspense>
        ) : (
          <pre key={version} tabIndex={0} aria-label={label + " text"}
            className="min-h-32 max-h-[28dvh] flex-1 overflow-auto overscroll-contain whitespace-pre-wrap rounded-xl border border-slate-200/80 bg-slate-50 p-4 font-mono text-sm leading-6 text-midnight [overflow-wrap:anywhere] sm:min-h-56 sm:max-h-[50dvh] dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-active)] dark:text-slate-100">
            {highlightedText(value.text, opposite && "text" in opposite ? opposite.text : undefined, isSource)}
          </pre>
        ))}
      </section>
    );
  }

  return (
    <StudioDialogModal isOpen size="media" layout="editor" isDismissable={!restoring}
      isKeyboardDismissDisabled={restoring} onOpenChange={open => { if (!open && !restoring) close(); }}
      dialogAriaLabel={title}>
      <StudioDialogHeader title={title} description={snapshot.path} descriptionClassName="truncate"
        onClose={close} closeButtonDisabled={restoring} />
      <StudioDialogBody scrollable className="space-y-4">
        {map && <Text variant="bodyCompact" tone="muted">Saved places, routes and notes at the same scale. Site scripts and background tiles are off.</Text>}
        {source && (
          <div className={props.kind === "model" && (other || paths.length || versions.length > 1)
            ? "grid grid-cols-2 gap-2 sm:gap-4" : other ? "grid gap-4 sm:grid-cols-2" : ""}>
            {pane(true)}
            {pane(false)}
          </div>
        )}
        {failure ? (
          <InlineNotice role="alert" tone="danger" actions={<Button variant="ghost" size="sm" onPress={retry}>Try again</Button>}>
            {failure}
          </InlineNotice>
        ) : source && !current ? <LoadingStatus>Opening versions…</LoadingStatus> : null}
        {loading ? <LoadingStatus>Finding saved versions…</LoadingStatus> : error ? (
          <InlineNotice role="alert" tone="danger" actions={<Button variant="ghost" size="sm" onPress={load}>Try again</Button>}>
            Couldn’t load this file’s history.
          </InlineNotice>
        ) : (versions.length < 2 && !otherPath) || next !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            {versions.length < 2 && (
              <Text variant="bodyCompact" tone="muted">
                {next !== null ? "Look further back for earlier saves." :
                  source ? "This file has one saved version." : "No saved versions found for this path."}
              </Text>
            )}
            {next !== null && <Button variant="ghost" size="sm" onPress={() => {
              if (otherPath && source) setSelection({ source, path: otherPath });
              load();
            }} isDisabled={restoring}>Load older versions</Button>}
          </div>
        ) : null}
        {restoreError && <InlineNotice role="alert" tone="danger">{restoreError}</InlineNotice>}
      </StudioDialogBody>
      {current && (
        <StudioDialogFooter divider padding="default" className="flex flex-wrap items-center justify-between gap-3">
          <Text variant="bodyCompact" tone="muted" className="max-h-[18dvh] min-w-0 flex-1 basis-52 overflow-y-auto [overflow-wrap:anywhere]" role="status">
            {otherPath ? "Actions apply to " + snapshot.path + "." :
              blocked ?? (selectedMap && mapBase ? mapRestoreCopy(mapBase, selectedMap, confirming) : confirming
              ? "Save " + current.source.rev.slice(0, 8) + " as the newest version of " + snapshot.path + "? All earlier versions will stay in History."
              : "Restoring creates a new version of this file only.")}
          </Text>
          {(props.onUseVersion || showRestore || (otherPath && !readOnly)) && (
            <div className="ml-auto flex max-w-full flex-wrap justify-end gap-2">
              {props.kind === "model" && "bytes" in current.source && !confirming && sourceRadius && (
                <SavedModelActions projectId={projectId} originId={originId} path={snapshot.path}
                  editor={props.file} selected={current.source} unavailable={readOnly || saving || restoring}
                  changed={!!props.changed || snapshot.blobOid !== props.file.blobOid} />
              )}
              {props.onUseVersion && !(confirming && showRestore) && (
                <Button variant="outline" data-testid="file-version-use-in-chat" isDisabled={!canReference}
                  title="Use the selected saved version in chat" onPress={() => {
                    if (!mounted.current || !canReference || !props.onUseVersion) return;
                    props.onUseVersion(snapshot.path, { revision: current.source.rev, blobOid: current.source.blobOid });
                    close();
                  }}>
                  Use in chat
                </Button>
              )}
              {showRestore && <>
                {confirming && <Button variant="ghost" onPress={() => setPendingRevision(null)} isDisabled={restoring}>Cancel</Button>}
                <Button variant="primary" data-testid="file-version-restore" isDisabled={!!blocked || saving || !!failure}
                  isPending={restoring} onPress={() => {
                    setRestoreError(null);
                    if (confirming) void apply();
                    else setPendingRevision(current.source.rev);
                  }}>
                  {confirming ? "Confirm restore" : "Restore selected version"}
                </Button>
              </>}
            </div>
          )}
        </StudioDialogFooter>
      )}
    </StudioDialogModal>
  );
}

function mapRestoreCopy(base: FileVersionMap, selected: FileVersionMap, confirming: boolean) {
  const paths = selected.files.filter((file, i) => file.blobOid !== base.files[i].blobOid).map(file => file.path);
  if (!confirming) return "Restoring saves " + paths.length + (paths.length === 1 ? " file" : " files") + " as a new map version.";
  return "Restore " + paths.join(", ") + " from " + selected.rev.slice(0, 8) + "? This includes all properties, even those hidden here. Earlier versions stay in History.";
}
