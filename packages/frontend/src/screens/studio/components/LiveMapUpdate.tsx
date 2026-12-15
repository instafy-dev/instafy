import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Refresh } from "iconoir-react";
import { IconButton } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
import { controllerClient } from "../../../sdk/instafy";
import { OBJECT_ID, pinnedOrigin, type FileHistoryScope } from "./fileVersionHistory";
import { followSavedRevision } from "./followSavedRevision";
import { filesOwnRevisions } from "./filesVersioning";
import { savedMapInputs } from "./savedMapInputs";
import { onWorkspaceReconnect } from "./workspaceReconnect";

export type MapCheckpoint = { key: string; rev: string; inputs?: string };

export interface MapMachine {
  runtimeId: string;
  folderOrigin: string;
  checkpoint: RefObject<MapCheckpoint | null>;
  onMessage: (message: string | null) => void;
}

interface Props extends MapMachine {
  projectId: string;
  originId: string;
  path: string;
  listedRev: string | null;
}

const unavailable = "Couldn’t verify the saved map and its layers. This view may be out of date.";

async function latestMapRevision(scope: FileHistoryScope) {
  const listing = await controllerClient.workspace.files.listAt({
    ...pinnedOrigin(scope), path: scope.path, syncMode: "blocking",
  });
  if (!listing?.ok || listing.originId !== scope.originId || !listing.rev || !OBJECT_ID.test(listing.rev) ||
      listing.entries.length !== 1) return null;
  const entry = listing.entries[0];
  return entry.kind === "file" && entry.path === scope.path ? listing.rev : null;
}

/** The gateway owns the saved files. A separate machine serves the open map. */
export function LiveMapUpdate({ projectId, originId, path, runtimeId, folderOrigin, onMessage, listedRev, checkpoint }: Props) {
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState<() => void>();
  const waiting = useRef<{ rev: string } | "reconnect" | null>(null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const scope = { projectId, originId, path, kind: "map" as const };
    const key = JSON.stringify([projectId, originId, path, runtimeId, folderOrigin]);
    const seen = new Set<string>();
    let work = Promise.resolve();
    let lookups = 0;
    let receipts = 0;

    async function update(rev: string, recoveredAt?: number) {
      if (signal.aborted) return;
      const superseded = () => recoveredAt !== undefined && receipts !== recoveredAt;
      let message = unavailable;
      try {
        const previous = checkpoint.current;
        const inputs = await savedMapInputs(scope, rev, signal);
        // A missing layer in the initial revision must not block its repair.
        // Only the baseline may be unknown. Always verify the target above.
        const before = previous && previous.rev !== rev
          ? previous.inputs ?? await savedMapInputs(scope, previous.rev, signal).catch(() => undefined)
          : undefined;
        if (signal.aborted || superseded()) return;
        setRetry(undefined);
        onMessage(null);
        if (inputs === before) {
          checkpoint.current = { key, rev, inputs };
          return;
        }
        setPending(true);
        message = "The map was saved, but this view couldn’t update.";
        const result = await followSavedRevision({ projectId, runtimeId, originId: folderOrigin, saved: rev });
        if (signal.aborted) return;
        if (result === "current") {
          checkpoint.current = { key, rev, inputs };
          return;
        }
        if (result === "blocked") message = "This map has local changes. Save them before retrying the update.";
      } catch {
        // Leave the last view and both History selections in place.
      } finally {
        if (!signal.aborted) setPending(false);
      }
      if (!signal.aborted && !superseded()) {
        onMessage(message);
        setRetry(() => () => enqueue(rev, true));
      }
    }

    function remember(rev: string) {
      seen.add(rev);
      if (seen.size > 32) seen.delete(seen.values().next().value!);
    }

    // A restore can reach this tab through the save receipt and the event
    // stream in either order. Serialize updates so they never race for a lease.
    function enqueue(rev: unknown, retrying = false) {
      if (signal.aborted || typeof rev !== "string" || !OBJECT_ID.test(rev) || (!retrying && seen.has(rev))) return;
      if (!listedRev) {
        waiting.current = { rev };
        return;
      }
      receipts++;
      remember(rev);
      work = work.then(() => update(rev));
    }

    // The stream has no replay. Allow a new receipt to proceed during the
    // lookup, then discard a late answer before it can move the checkout.
    async function reconnect(retrying = false) {
      if (signal.aborted) return;
      if (!listedRev) {
        waiting.current = "reconnect";
        return;
      }
      const request = ++lookups;
      const start = receipts;
      const rev = await latestMapRevision(scope).catch(() => null);
      work = work.then(() => {
        if (signal.aborted || request !== lookups || start !== receipts) return;
        if (!rev) {
          onMessage(unavailable);
          setRetry(() => () => reconnect(true));
        } else if (rev === checkpoint.current?.rev) {
          setRetry(undefined);
          onMessage(null);
        } else if (retrying || !seen.has(rev)) {
          remember(rev);
          return update(rev, start);
        }
      });
    }

    if (listedRev) {
      const previous = checkpoint.current;
      if (!previous || previous.key !== key) checkpoint.current = { key, rev: listedRev };
      else if (previous.rev !== listedRev) enqueue(listedRev);
      if (waiting.current === "reconnect") void reconnect();
      else enqueue(waiting.current?.rev);
      waiting.current = null;
    }
    const unsubscribeReconnect = onWorkspaceReconnect(projectId, reconnect);
    const unsubscribe = filesOwnRevisions().subscribe(commit => {
      if (commit.projectId === projectId && commit.originId === originId) enqueue(commit.rev);
    });
    function received(event: Event) {
      const detail = (event as CustomEvent).detail;
      const data = detail?.data;
      if (detail?.kind !== "workspace.commit" || detail.projectId !== projectId || data?.originId !== originId) return;
      const hook = data.source === "git-service-hook" && data.projectId === projectId;
      const receipt = data.source == null && data.projectId == null && data.originMode === "hosted" &&
        typeof data.receiptId === "string" && data.receiptId.length > 0;
      if (hook || receipt) enqueue(data.rev);
    }
    window.addEventListener("instafy:workspace-commit", received);
    return () => {
      controller.abort();
      unsubscribeReconnect();
      unsubscribe();
      window.removeEventListener("instafy:workspace-commit", received);
      onMessage(null);
    };
  }, [projectId, originId, path, runtimeId, folderOrigin, onMessage, listedRev, checkpoint]);

  if (pending) return <span role="status" aria-label="Updating map"><Spinner size="sm" /></span>;
  return retry ? <IconButton size="sm" variant="ghost" aria-label="Retry map update" title="Retry map update" onPress={retry}>
    <Refresh className="h-4 w-4" aria-hidden="true" />
  </IconButton> : null;
}
