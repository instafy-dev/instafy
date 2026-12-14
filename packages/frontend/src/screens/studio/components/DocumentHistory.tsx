import { useEffect, useMemo, useRef, useState } from "react";
import { Clock } from "iconoir-react";
import { Button, IconButton } from "../../../components/Button";
import { InlineNotice } from "../../../components/InlineNotice";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { Select } from "../../../components/Select";
import { Text } from "../../../components/Text";
import { StudioDialogBody, StudioDialogFooter, StudioDialogHeader } from "../../../components/aria/StudioDialogLayout";
import { StudioDialogModal } from "../../../components/aria/StudioModal";
import { useStatus } from "../../../status/useStatus";
import type { CodeFile } from "../../../types";
import { isFileBufferDirty, sameSavedBufferIds, savedBufferIds } from "./filesVersioning";
import type { RestoreFileRequest } from "./useFilesPanelSave";
import {
  listFileVersions, readFileVersion, type FileHistoryScope, type FileVersion, type FileVersionText,
} from "./fileVersionHistory";

interface DocumentHistoryProps {
  projectId: string;
  originId: string;
  file: CodeFile;
  compact: boolean;
  readOnly: boolean;
  saving: boolean;
  restore: (request: RestoreFileRequest) => Promise<string | null>;
}

export function DocumentHistory(props: DocumentHistoryProps) {
  const [open, setOpen] = useState(false);
  const Action = props.compact ? IconButton : Button;
  return (
    <>
      <Action variant="ghost" size="sm" onPress={() => setOpen(true)} aria-label="Version history"
        title="Version history" data-testid="file-version-history">
        <Clock className="h-4 w-4" aria-hidden="true" />
        {!props.compact && "History"}
      </Action>
      {open && <DocumentHistoryDialog {...props} close={() => setOpen(false)} />}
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

type Comparison = { source: FileVersionText; other: FileVersionText | null };

function useComparison(scope: FileHistoryScope, source: string | undefined, other: string | undefined) {
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    setFailure(null);
    async function read(commit: string) {
      const first = await readFileVersion(scope, commit);
      if (cancelled) return;
      const second = other ? await readFileVersion(scope, other) : null;
      if (!cancelled) setComparison({ source: first, other: second });
    }
    void read(source).catch(error => {
      if (!cancelled) setFailure(error instanceof Error ? error.message : "Couldn’t open this version.");
    });
    return () => { cancelled = true; };
  }, [scope, source, other, attempt]);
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

function DocumentHistoryDialog({
  projectId, originId, file, readOnly, saving, restore, close,
}: DocumentHistoryProps & { close: () => void }) {
  // The keyed toolbar unmounts the entire comparison on a file or space switch.
  const [snapshot] = useState(file);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const scope = useMemo(() => ({ projectId, originId, path: snapshot.path }), [projectId, originId, snapshot]);
  const { showStatus } = useStatus();
  const { versions, loading, error, next, load } = useFileVersions(scope);
  const [selection, setSelection] = useState<{ source: string; other: string } | null>(null);
  const source = selection?.source ?? versions[1]?.commit ?? versions[0]?.commit;
  const other = selection?.other ?? (versions.length > 1 ? versions[0].commit : undefined);
  const { current, failure, retry } = useComparison(scope, source, other);
  const [pendingRevision, setPendingRevision] = useState<string | null>(null);
  const confirming = pendingRevision !== null && pendingRevision === current?.source.rev;
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const changed = !sameSavedBufferIds(savedBufferIds(snapshot), savedBufferIds(file));
  const blocked = readOnly ? "This file is read-only." :
    isFileBufferDirty(file) ? "Save your edits before restoring. This comparison shows saved versions only." :
    changed ? "The open file has changed. Reopen history to compare it again." :
    !snapshot.blobOid ? "Reopen the file to check its saved version before restoring." :
    current?.source.blobOid === snapshot.blobOid ? "This version already matches the open file." : null;

  async function apply() {
    if (!current || blocked || saving || restoring || !confirming) return;
    setRestoring(true);
    try {
      const message = await restore({ projectId, file: snapshot, ...current.source });
      if (!mounted.current) return;
      if (message) {
        setRestoreError(message);
        return;
      }
      close();
      showStatus("Version restored. Your previous version is in History.", "success", 4500);
    } catch {
      setRestoreError("Couldn’t confirm the restore. Check History before trying again.");
    } finally {
      setRestoring(false);
      setPendingRevision(null);
    }
  }

  function pane(isSource: boolean) {
    const label = isSource ? "Selected version" : "Compare with";
    const version = isSource ? source : other;
    if (!version) return null;
    const value = isSource ? current?.source : current?.other;
    const opposite = isSource ? current?.other : current?.source;
    return (
      <section className="flex min-w-0 flex-col gap-2" aria-label={label}>
        <Text variant="captionStrong" tone="muted">{label}</Text>
        <Select native size="sm" aria-label={label} value={version} disabled={restoring || !other}
          onChange={event => {
            if (!source || !other) return;
            const commit = event.target.value;
            // Choosing the opposite side swaps them, even with just two saves.
            const swap = commit === (isSource ? other : source);
            setSelection(isSource ? { source: commit, other: swap ? source : other }
              : { source: swap ? other : source, other: commit });
            setPendingRevision(null);
            setRestoreError(null);
          }}>
          {versions.map((item, index) => (
            <option key={item.commit} value={item.commit}>{index === 0 ? "Latest · " : ""}{versionLabel(item)}</option>
          ))}
        </Select>
        {value && (
          <pre key={version} tabIndex={0} aria-label={label + " text"}
            className="min-h-32 max-h-[28dvh] flex-1 overflow-auto overscroll-contain whitespace-pre-wrap rounded-xl border border-slate-200/80 bg-slate-50 p-4 font-mono text-sm leading-6 text-midnight [overflow-wrap:anywhere] sm:min-h-56 sm:max-h-[50dvh] dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-active)] dark:text-slate-100">
            {highlightedText(value.text, opposite?.text, isSource)}
          </pre>
        )}
      </section>
    );
  }

  return (
    <StudioDialogModal isOpen size="media" layout="editor" isDismissable={!restoring}
      isKeyboardDismissDisabled={restoring} onOpenChange={open => { if (!open && !restoring) close(); }}
      dialogAriaLabel="Version history">
      <StudioDialogHeader title="Version history" description={snapshot.path} descriptionClassName="truncate"
        onClose={close} closeButtonDisabled={restoring} />
      <StudioDialogBody scrollable className="space-y-4">
        {source && (
          <div className={other ? "grid gap-4 sm:grid-cols-2" : ""}>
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
        ) : versions.length < 2 || next !== null ? (
          <div className="flex flex-wrap items-center gap-2">
            {versions.length < 2 && (
              <Text variant="bodyCompact" tone="muted">
                {next !== null ? "Look further back for earlier saves." :
                  source ? "This file has one saved version." : "No saved versions found for this path."}
              </Text>
            )}
            {next !== null && <Button variant="ghost" size="sm" onPress={load} isDisabled={restoring}>Load older versions</Button>}
          </div>
        ) : null}
        {restoreError && <InlineNotice role="alert" tone="danger">{restoreError}</InlineNotice>}
      </StudioDialogBody>
      {current && (
        <StudioDialogFooter divider padding="default" className="flex flex-wrap items-center justify-between gap-3">
          <Text variant="bodyCompact" tone="muted" className="min-w-0 flex-1 basis-52 [overflow-wrap:anywhere]" role="status">
            {blocked ?? (confirming
              ? "Save " + current.source.rev.slice(0, 8) + " as the newest version of " + snapshot.path + "? All earlier versions will stay in History."
              : "Restoring creates a new version of this file only.")}
          </Text>
          {!readOnly && (
            <div className="ml-auto flex gap-2">
              {confirming && <Button variant="ghost" onPress={() => setPendingRevision(null)} isDisabled={restoring}>Cancel</Button>}
              <Button variant="primary" data-testid="file-version-restore" isDisabled={!!blocked || saving || !!failure}
                isPending={restoring} onPress={() => {
                  setRestoreError(null);
                  if (confirming) void apply();
                  else setPendingRevision(current.source.rev);
                }}>
                {confirming ? "Confirm restore" : "Restore selected version"}
              </Button>
            </div>
          )}
        </StudioDialogFooter>
      )}
    </StudioDialogModal>
  );
}
