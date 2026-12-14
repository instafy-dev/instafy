import { useLayoutEffect, useRef, useState } from "react";
import { requestConversationLayout } from "../services/runtimeController/conversationLayouts";
import { conversationSurfaceScope, type useConversationSurfacesOwner } from "./conversationSurfaces";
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
  const key = enabled && remote && owner.savedScope?.(scope) === "controller:" + remote ? "controller:" + remote : null;
  const latest = useRef(inputs);
  const commands = useRef<Commands | null>(null);
  const [notice, setNotice] = useState<{ key: string; kind: Notice } | null>(null);
  useLayoutEffect(() => { latest.current = inputs; });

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
    let dirty = false;
    try { dirty = sessionStorage.getItem(pendingKey) === "1"; } catch { /* Memory only. */ }
    const mark = (value: boolean) => {
      dirty = value;
      try {
        if (value) sessionStorage.setItem(pendingKey, "1");
        else sessionStorage.removeItem(pendingKey);
      } catch { /* The in-memory flag still guards this visit. */ }
    };
    let observed = stamp(local());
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
        if (saved === here) {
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
          const next = { ...restored, ratio: prior.ratio, split: restored.split && prior.split };
          observed = stamp(toConversationLayoutWire(next));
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
  }, [key, scope, userId, projectId, conversationId]);

  useLayoutEffect(() => { commands.current?.changed(); }, [owner.revision]);
  return notice && key === notice.key && !inputs.protectedView ? {
    kind: notice.kind,
    resume: () => commands.current?.resume(),
    keep: () => commands.current?.keep(),
    retry: () => commands.current?.retry(),
  } : null;
}
