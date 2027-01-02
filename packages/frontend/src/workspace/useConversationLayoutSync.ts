import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { requestConversationLayout } from "../services/runtimeController/conversationLayouts";
import {
  closeConversationPreview, conversationSurfaceScope, type useConversationSurfacesOwner,
} from "./conversationSurfaces";
import { toConversationLayoutWire, type ConversationLayoutWire } from "./conversationLayoutWire";
import { resolveConversationLayout } from "./resolveConversationLayout";
import { pendingConversationLayoutKey } from "./workspaceTabPersistence";

type Inputs = {
  owner: ReturnType<typeof useConversationSurfacesOwner>;
  scope: string | null;
  userId: string | null;
  projectId: string | null;
  conversationId: string | null;
  enabled: boolean;
  protectedView: boolean;
};

type Notice = "choose" | "retry";
type Commands = {
  changed: () => void;
  resume: () => void;
  keep: () => void;
  retry: () => void;
};

function stamp(value: ConversationLayoutWire | null) {
  return value && JSON.stringify([value.files, value.previewIds, value.resourceId, value.activeId, value.context]);
}

// Each mounted, confirmed chat owns a serial stream of reads and conditional
// writes. A scope change cancels it, including any nested preview lookups.
export function useConversationLayoutSync(inputs: Inputs) {
  const { owner, scope, userId, projectId, conversationId, enabled } = inputs;
  const remote = conversationSurfaceScope(userId, projectId, conversationId);
  const bound = remote && owner.savedScope?.(scope) === "controller:" + remote ? "controller:" + remote : null;
  const key = enabled ? bound : null;
  // Cached tabs are available before the controller answers. A new visit,
  // even to the same chat after a pause in sync, must settle independently.
  // Once settled, keep consumers mounted through background preview checks.
  const entry = useMemo(() => ({ key, scope }), [key, scope]);
  const [settled, setSettled] = useState<typeof entry | null>(null);
  const waiting = useRef<{ key: string; initial: string | null; changed: boolean } | null>(null);
  const latest = useRef(inputs);
  const commands = useRef<Commands | null>(null);
  const [notice, setNotice] = useState<{ key: string; kind: Notice } | null>(null);
  useLayoutEffect(() => { latest.current = inputs; });

  // A chat can still be usable during a history refresh. Don't mistake a
  // tab opened while sync was gated for a stale snapshot on the next GET.
  useLayoutEffect(() => {
    if (!bound || enabled) return;
    const here = stamp(toConversationLayoutWire(owner.read(scope)));
    if (waiting.current?.key !== bound) {
      waiting.current = { key: bound, initial: here, changed: false };
    } else if (waiting.current.initial !== here && !waiting.current.changed) {
      waiting.current.changed = true;
      try { sessionStorage.setItem(pendingConversationLayoutKey(bound), "1"); } catch { /* Memory only. */ }
    }
  }, [bound, enabled, owner, scope]);

  useLayoutEffect(() => {
    if (!key || !scope || !userId || !projectId || !conversationId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const target = { userId, projectId, conversationId, signal };
    const savedScope = key;
    const localScope = scope;
    const current = () => !signal.aborted && latest.current.owner.savedScope?.(scope) === key;
    const read = () => latest.current.owner.read(scope);
    const local = () => toConversationLayoutWire(read());
    const blocked = () => latest.current.protectedView || read().artifactPicked;
    const pendingKey = pendingConversationLayoutKey(key);
    let dirty = waiting.current?.key === key && waiting.current.changed;
    waiting.current = null;
    try { dirty ||= sessionStorage.getItem(pendingKey) === "1"; } catch { /* Memory only. */ }
    const mark = (value: boolean) => {
      dirty = value;
      try {
        if (value) sessionStorage.setItem(pendingKey, "1");
        else sessionStorage.removeItem(pendingKey);
      } catch { /* The in-memory flag still guards this visit. */ }
    };
    let observed = stamp(local());
    let filtered: { revision: string | null; stamp: string | null } | undefined;
    let revision: string | null | undefined;
    let running = false;
    let pending: Notice | null = null;
    let unsupported = false;
    function show(kind: Notice | null) {
      pending = kind;
      setNotice(kind && key ? { key, kind } : null);
    }
    show(null);

    async function sync(action: "entry" | "refresh" | "resume" | "write" | "conflict"): Promise<void> {
      if (!current() || running || unsupported) return;
      running = true;
      const before = stamp(local());
      const wasDirty = dirty;
      try {
        const writing = action === "write" && revision !== undefined;
        const result = await requestConversationLayout(writing && revision !== undefined
          ? { ...target, method: "PUT", baseRevision: revision, layout: local() }
          : { ...target, method: "GET" });
        if (!current()) return;
        if (result.kind === "revoked") {
          revision = undefined;
          setSettled(null);
          mark(false);
          show(null);
          latest.current.owner.forgetSaved?.(localScope, savedScope);
          return;
        }
        if (writing && result.kind === "conflict") {
          // A 409 never triggers an unconditional replay, even after a clear.
          running = false;
          await sync("conflict");
          return;
        }
        if (result.kind !== "ok") {
          unsupported = result.kind === "unsupported";
          revision = undefined;
          if (!unsupported && (dirty || pending)) show("retry");
          return;
        }
        revision = result.revision;
        const saved = stamp(result.layout);
        const here = stamp(local());
        if (saved === here || (!writing && filtered?.revision === revision && filtered.stamp === here)) {
          // A cached layout can still point at a preview whose access changed.
          // Recheck even if the server revision is unchanged. Drop only the
          // unavailable views, retaining live buffers and local selections.
          const cached = local();
          if (!writing && cached?.previewIds.length) {
            const checked = await resolveConversationLayout(target.projectId, cached, signal);
            if (!current()) return;
            if (stamp(local()) !== here) {
              show("choose");
              return;
            }
            const prior = read();
            let next = prior;
            for (const preview of prior.previews) {
              if (!cached.previewIds.includes(preview.previewId) || checked.previews.some(view => view.id === preview.id)) continue;
              next = closeConversationPreview(next, preview.id, false);
              if (prior.resourceId === preview.id) {
                next = { ...next, activeId: "chat", resourceId: checked.resourceId, split: false };
              }
            }
            if (next !== prior) {
              observed = stamp(toConversationLayoutWire(next));
              filtered = { revision, stamp: observed };
              latest.current.owner.update(scope, () => next);
            }
          }
          mark(false);
          show(null);
          return;
        }
        if (writing || (action !== "conflict" && revision === null)) {
          // The local view changed during a PUT, or this is the first device
          // to have a layout. Only the latest local view needs to be written.
          mark(true);
          show(null);
        } else if (action !== "conflict" && !wasDirty && before === saved && dirty) {
          show(null);
        } else if (blocked() || here !== before || (action !== "resume" &&
          (action !== "entry" || dirty || (read().artifactId === null && result.layout?.context !== "paused")))) {
          show("choose");
        } else {
          const restored = await resolveConversationLayout(target.projectId, result.layout, signal);
          if (!current()) return;
          if (blocked() || stamp(local()) !== before) {
            show("choose");
            return;
          }
          // Keep this device's divider. Record the applied state before the
          // owner renders so hydration (including filtered previews) never echoes.
          const prior = read();
          const next = { ...restored, ratio: prior.ratio, split: restored.split && prior.split,
            // Resume views is a choice of the person (see ConversationSurfaces.recentViews).
            ...(action === "resume" && { recentViews: [] }) };
          observed = stamp(toConversationLayoutWire(next));
          filtered = observed !== saved ? { revision, stamp: observed } : undefined;
          mark(false);
          show(null);
          latest.current.owner.update(scope, () => next);
        }
      } catch {
        if (current()) {
          revision = undefined;
          show("retry");
        }
        return;
      } finally {
        running = false;
        // A null revision is a confirmed empty layout. An unavailable
        // initial read leaves this visit pending until a successful retry.
        if (current() && (revision !== undefined || unsupported)) setSettled(entry);
      }
      if (current() && dirty && !pending && revision !== undefined) void sync("write");
    }

    const refresh = () => {
      if (document.visibilityState !== "hidden") void sync("refresh");
    };
    commands.current = {
      changed() {
        const next = stamp(local());
        if (unsupported || next === observed) return;
        observed = next;
        mark(true);
        if (!pending) void sync("write");
      },
      resume() { if (!blocked()) void sync("resume"); },
      keep() {
        if (running || pending !== "choose") return;
        show(null);
        mark(true);
        void sync("write");
      },
      retry: refresh,
    };
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    void sync("entry");
    return () => {
      controller.abort();
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
      commands.current = null;
    };
  }, [entry, key, scope, userId, projectId, conversationId]);

  useLayoutEffect(() => { commands.current?.changed(); }, [owner.revision]);
  const visibleNotice = notice && key === notice.key && !inputs.protectedView ? {
    kind: notice.kind,
    resume: () => commands.current?.resume(),
    keep: () => commands.current?.keep(),
    retry: () => commands.current?.retry(),
  } : null;
  return { notice: visibleNotice, ready: settled === entry };
}
