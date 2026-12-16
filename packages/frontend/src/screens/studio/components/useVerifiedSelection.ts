import { useCallback, useLayoutEffect, useState } from "react";
import { filesOwnRevisions } from "./filesVersioning";
import { onWorkspaceReconnect } from "./workspaceReconnect";

/** A selection belongs to a chat and its active resource. It survives the
 * phone's switch to Chat, but never becomes part of the persisted layout. */
export function useVerifiedSelection<P extends { path: string; originId: string }, D>(
  projectId: string | null, chat: string | null, resource: string | null, dirty: Set<string>,
  { verify, checking, stale, relatedFile }: {
    verify: (projectId: string, pick: P, signal: AbortSignal, revision?: string) => Promise<D>;
    checking: D;
    stale: D;
    relatedFile?: (details: D) => string | undefined;
  },
) {
  const key = projectId && chat && resource ? JSON.stringify([projectId, chat, resource]) : null;
  const [focus, setFocus] = useState<{
    key: string; active?: { pick: P }; suspended?: P; details: D; related?: string;
  } | null>(null);
  const clear = useCallback(() => setFocus(null), []);
  const change = useCallback((id: string, next: P | "invalidate" | "reselect" | null, reload?: "suspend" | "confirm") => {
    if (!key || id !== resource) return;
    if (next === "invalidate") setFocus(current => current?.key === key ? { key, details: stale } : current);
    else if (!next) clear();
    else if (next === "reselect") setFocus({ key, details: stale });
    else if (reload) {
      // Only the original gesture object can cross a live reload. A clear,
      // newer tap, lost verification or dirty layer must win over a late reply.
      setFocus(current => {
        if (current?.key !== key) return current;
        if (reload === "suspend") {
          if (current.active?.pick !== next) return current;
          if (!current.related) return { key, details: stale };
          return { key, suspended: next, details: checking, related: current.related };
        }
        return current.suspended === next
          ? { key, active: { pick: next }, details: checking, related: current.related } : current;
      });
    } else setFocus({ key, active: { pick: next }, details: checking });
  }, [clear, key, resource, checking, stale]);

  const current = focus?.key === key ? focus : null;
  const active = current?.active;
  const pick = active?.pick;
  const target = pick ?? current?.suspended;
  const unsaved = Boolean(target && (dirty.has(target.path) || (current?.related && dirty.has(current.related))));
  useLayoutEffect(() => {
    if (focus && focus.key !== key) clear();
    else if (unsaved && key) setFocus({ key, details: stale });
  }, [clear, focus, key, unsaved, stale]);

  useLayoutEffect(() => {
    if (!projectId || !key || !active || unsaved) return;
    const { pick } = active;
    const { originId } = pick;
    let controller: AbortController | undefined;
    const check = (revision?: string) => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      // Suspend the previous hint while rechecking. A delayed response may
      // never replace a more recent click, or revive a stale selection.
      setFocus(prev => prev?.active === active && prev.details !== checking ? { ...prev, details: checking } : prev);
      void verify(projectId, pick, signal, revision).then(details => {
        if (!signal.aborted) setFocus(prev => prev?.active === active
          ? { ...prev, details, related: relatedFile?.(details) } : prev);
      }, () => {
        if (!signal.aborted) setFocus(prev => prev?.active === active ? { key, details: stale } : prev);
      });
    };
    check();
    const unsubscribe = filesOwnRevisions().subscribe(commit => {
      if (commit.projectId === projectId && commit.originId === originId) check(commit.rev ?? undefined);
    });
    function received(event: Event) {
      const detail = (event as CustomEvent).detail;
      if (detail?.kind === "workspace.commit" && detail.projectId === projectId && detail.data?.originId === originId) check(detail.data.rev ?? undefined);
    }
    const unsubscribeReconnect = onWorkspaceReconnect(projectId, check);
    window.addEventListener("instafy:workspace-commit", received);
    return () => {
      controller?.abort();
      unsubscribeReconnect();
      unsubscribe();
      window.removeEventListener("instafy:workspace-commit", received);
    };
  }, [key, projectId, active, unsaved, verify, checking, stale, relatedFile]);

  return { details: unsaved ? stale : current?.details, pick: unsaved ? undefined : pick, change, clear };
}
