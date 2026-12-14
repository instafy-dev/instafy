import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Refresh } from "iconoir-react";
import { IconButton } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
import { controllerClient } from "../../../sdk/instafy";
import { WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS } from "../../../services/runtimeController/workspaceSave";
import { OBJECT_ID } from "./fileVersionHistory";
import { filesOwnRevisions } from "./filesVersioning";
import { savedMapInputs } from "./savedMapInputs";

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

/** The gateway owns the saved files. A separate machine serves the open map. */
export function LiveMapUpdate({ projectId, originId, path, runtimeId, folderOrigin, onMessage, listedRev, checkpoint }: Props) {
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState<() => void>();
  const waiting = useRef<string | null>(null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const scope = { projectId, originId, path, kind: "map" as const };
    const key = JSON.stringify([projectId, originId, path, runtimeId, folderOrigin]);
    const seen = new Set<string>();
    let work = Promise.resolve();

    async function update(rev: string) {
      if (signal.aborted) return;
      let message = "Couldn’t verify the saved map and its layers. This view may be out of date.";
      try {
        const previous = checkpoint.current;
        const inputs = await savedMapInputs(scope, rev, signal);
        // A missing layer in the initial revision must not block its repair.
        // Only the baseline may be unknown. Always verify the target above.
        const before = previous && previous.rev !== rev
          ? previous.inputs ?? await savedMapInputs(scope, previous.rev, signal).catch(() => undefined)
          : undefined;
        if (signal.aborted) return;
        setRetry(undefined);
        onMessage(null);
        if (inputs === before) {
          checkpoint.current = { key, rev, inputs };
          return;
        }
        setPending(true);
        message = "The map was saved, but this view couldn’t update.";
        // The saved form follows main under the checkout lock. It preserves
        // local work and reloads changed sites through their own renderer.
        // Never supply paths for an older machine to revert.
        const result = await controllerClient.workspace.git.revertPaths({
          projectId, runtimeId, originId: folderOrigin, routing: "default",
          paths: [], saved: rev, leaseConflictRetryDelayMs: WORKSPACE_SAVE_LEASE_RETRY_DELAY_MS,
        });
        if (signal.aborted) return;
        if (result?.ok && result.originId === folderOrigin) {
          if (result.moved === true) {
            checkpoint.current = { key, rev, inputs };
            return;
          }
          if (result.moved === false) message = "This map has local changes. Save them before retrying the update.";
        }
      } catch {
        // Leave the last view and both History selections in place.
      } finally {
        if (!signal.aborted) setPending(false);
      }
      if (!signal.aborted) {
        onMessage(message);
        setRetry(() => () => enqueue(rev, true));
      }
    }

    // A restore can reach this tab through the save receipt and the event
    // stream in either order. Serialize updates so they never race for a lease.
    function enqueue(rev: unknown, retrying = false) {
      if (signal.aborted || typeof rev !== "string" || !OBJECT_ID.test(rev) || (!retrying && seen.has(rev))) return;
      if (!listedRev) {
        waiting.current = rev;
        return;
      }
      seen.add(rev);
      if (seen.size > 32) seen.delete(seen.values().next().value!);
      work = work.then(() => update(rev));
    }
    if (listedRev) {
      const previous = checkpoint.current;
      if (!previous || previous.key !== key) checkpoint.current = { key, rev: listedRev };
      else if (previous.rev !== listedRev) enqueue(listedRev);
      enqueue(waiting.current);
      waiting.current = null;
    }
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
