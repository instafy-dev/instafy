import { useCallback, useLayoutEffect, useState } from "react";
import { filesOwnRevisions } from "./filesVersioning";
import { onWorkspaceReconnect } from "./workspaceReconnect";

/** A selection belongs to a chat and its active resource. It survives the
 * phone's switch to Chat, but never becomes part of the persisted layout. */
export function useVerifiedSelection<P extends { path: string; originId: string }, D>(
  projectId: string | null, chat: string | null, resource: string | null, dirty: Set<string>,
  { verify, checking, stale, relatedFile }: {
    verify: (projectId: string, pick: P, signal: AbortSignal) => Promise<D>;
    checking: D;
    stale: D;
    relatedFile?: (details: D) => string | undefined;
  },
) {
  const key = projectId && chat && resource ? JSON.stringify([projectId, chat, resource]) : null;
  const [focus, setFocus] = useState<{ key: string; pick?: P; details: D } | null>(null);
  const clear = useCallback(() => setFocus(null), []);
  const change = useCallback((id: string, next: P | "invalidate" | "reselect" | null) => {
    if (!key || id !== resource) return;
    if (next === "invalidate") setFocus(current => current?.key === key ? { key, details: stale } : current);
    else if (!next) clear();
    else setFocus(next === "reselect" ? { key, details: stale } : { key, pick: next, details: checking });
  }, [clear, key, resource, checking, stale]);

  const current = focus?.key === key ? focus : null;
  const pick = current?.pick;
  const layerPath = current && relatedFile?.(current.details);
  const unsaved = Boolean(pick && (dirty.has(pick.path) || (layerPath && dirty.has(layerPath))));
  useLayoutEffect(() => {
    if (focus && focus.key !== key) clear();
    else if (unsaved && key) setFocus({ key, details: stale });
  }, [clear, focus, key, unsaved, stale]);

  useLayoutEffect(() => {
    if (!projectId || !key || !pick || unsaved) return;
    const { originId } = pick;
    let controller: AbortController | undefined;
    const check = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      // Suspend the previous hint while rechecking. A delayed response may
      // never replace a more recent click, or revive a stale selection.
      setFocus(prev => prev?.pick === pick && prev.details !== checking ? { ...prev, details: checking } : prev);
      void verify(projectId, pick, signal).then(details => {
        if (!signal.aborted) setFocus(prev => prev?.pick === pick ? { ...prev, details } : prev);
      }, () => {
        if (!signal.aborted) setFocus(prev => prev?.pick === pick ? { key, details: stale } : prev);
      });
    };
    check();
    const unsubscribe = filesOwnRevisions().subscribe(commit => {
      if (commit.projectId === projectId && commit.originId === originId) check();
    });
    function received(event: Event) {
      const detail = (event as CustomEvent).detail;
      if (detail?.kind === "workspace.commit" && detail.projectId === projectId && detail.data?.originId === originId) check();
    }
    const unsubscribeReconnect = onWorkspaceReconnect(projectId, check);
    window.addEventListener("instafy:workspace-commit", received);
    return () => {
      controller?.abort();
      unsubscribeReconnect();
      unsubscribe();
      window.removeEventListener("instafy:workspace-commit", received);
    };
  }, [key, projectId, pick, unsaved, verify, checking, stale]);

  return { details: unsaved ? stale : current?.details, pick: unsaved ? undefined : pick, change, clear };
}
