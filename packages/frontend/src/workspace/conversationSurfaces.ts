import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { modelFormat } from "../ar/modelFile";
import type { ConversationState } from "../conversations/conversationState";
import { isRecord } from "../utils/isRecord";
import { isArtifactPath, isMapConfigPath } from "./artifactPath";
import { conversationLayoutKey, forgetConversationLayouts, loadConversationLayout, saveConversationLayout } from "./workspaceTabPersistence";

export type ConversationFileView = {
  id: string;
  path: string;
  line?: number;
  markdownView?: "edit" | "preview";
};
/**
 * A running site shown in the pane. Only its id and title are kept: the pane
 * mints a viewer address in memory when it mounts, so no address is stored.
 */
export type ConversationSitePreviewView = {
  id: string;
  previewId: string;
  title: string;
  /** Display only, supplied by the current frame. Never saved. */
  pageTitle?: string;
};
/** Only historical map previews need a path. A preview's web route is not its workspace folder. */
export type ArtifactVersion = { revision: string; blobOid: string; mapConfigPath?: string };
const GIT_OID = /^[0-9a-f]{40}$/;
export function isArtifactVersion(value: unknown, isPreview?: boolean): value is ArtifactVersion {
  if (!isRecord(value)) return false;
  const preview = isPreview ?? value.kind === "preview";
  return typeof value.revision === "string" && GIT_OID.test(value.revision)
    && typeof value.blobOid === "string" && GIT_OID.test(value.blobOid)
    && (preview ? typeof value.mapConfigPath === "string" && isMapConfigPath(value.mapConfigPath)
      && isArtifactPath(value.mapConfigPath) : !("mapConfigPath" in value));
}

export type ConversationSurfaces = {
  activeId: string;
  resourceId: string;
  /** null pauses context. Closing a target leaves the next view without a primary. */
  artifactId?: string | null;
  artifactPicked?: boolean;
  /** Explicit History choice scoped to one open view. Never restored with the layout. */
  artifactVersion?: ArtifactVersion & { id: string };
  recentViews?: string[];
  split: boolean;
  ratio: number;
  files: ConversationFileView[];
  previews: ConversationSitePreviewView[];
};
export const DEFAULT_CONVERSATION_SURFACES: ConversationSurfaces = {
  activeId: "chat", resourceId: "browser", split: true, ratio: 0.55, files: [], previews: [],
};
const MAX_FILES = 30;
const MAX_SITE_PREVIEWS = 10;
const MAX_SITE_PREVIEW_TITLE = 120;
// Controller preview ids (uuids). Anything shaped like an address or a host is refused.
const SITE_PREVIEW_ID = /^[A-Za-z0-9-]{8,64}$/;
export const isSitePreviewId = (value: unknown): value is string => typeof value === "string" && SITE_PREVIEW_ID.test(value);
export const sitePreviewViewId = (previewId: string) => `preview:${previewId}`;
const sitePreviewTitle = (value: string) => value.trim().slice(0, MAX_SITE_PREVIEW_TITLE);

export function updatePreviewPageTitle(state: ConversationSurfaces, previewId: string, pageTitle: string | null): ConversationSurfaces {
  const preview = state.previews.find(item => item.previewId === previewId);
  if (!preview || preview.pageTitle === (pageTitle ?? undefined)) return state;
  return { ...state, previews: state.previews.map(item =>
    item === preview ? { ...item, pageTitle: pageTitle ?? undefined } : item) };
}
export function conversationSurfaceScope(userId: string | null, projectId: string | null, conversationId: string | null): string | null {
  return userId && projectId && conversationId ? JSON.stringify([userId, projectId, conversationId]) : null;
}

const storageKey = (scope: string) => {
  const key = scope.startsWith("controller:") || scope.startsWith("draft:") ? conversationLayoutKey(scope) : scope;
  return `instafy:conversation-views:${key}`;
};

// Both reads and writes go through the same allowlist. The title on a
// preview card is distinct from any text the current page sent to Studio.
function layoutOf(value: ConversationSurfaces) {
  const files: ConversationFileView[] = [];
  const previews: ConversationSitePreviewView[] = [];
  const ids = new Set<string>();
  for (const file of value.files) {
    if (!file || typeof file.path !== "string" || !isArtifactPath(file.path) ||
        file.id !== `file:${file.path}` || ids.has(file.id)) continue;
    ids.add(file.id);
    files.push({
      id: file.id, path: file.path,
      ...(typeof file.line === "number" && Number.isFinite(file.line) ? { line: Math.max(1, Math.floor(file.line)) } : {}),
      ...(file.markdownView === "preview" || file.markdownView === "edit" ? { markdownView: file.markdownView } : {}),
    });
    if (files.length === MAX_FILES) break;
  }
  for (const preview of Array.isArray(value.previews) ? value.previews : []) {
    if (!preview || !isSitePreviewId(preview.previewId) || preview.id !== sitePreviewViewId(preview.previewId) ||
        ids.has(preview.id) || typeof preview.title !== "string" || !sitePreviewTitle(preview.title)) continue;
    ids.add(preview.id);
    const title = /:\/\/|\bp-[a-z0-9-]+--[a-z0-9-]+\.|[\p{Cc}\p{Cf}]/iu.test(preview.title) ? "Preview" : sitePreviewTitle(preview.title);
    previews.push({ id: preview.id, previewId: preview.previewId, title });
    if (previews.length === MAX_SITE_PREVIEWS) break;
  }
  const resourceId = ids.has(value.resourceId) ? value.resourceId : "browser";
  return {
    activeId: value.activeId === resourceId ? resourceId : "chat",
    resourceId, files, previews,
    split: value.split !== false,
    ratio: typeof value.ratio === "number" && Number.isFinite(value.ratio) ? Math.min(0.7, Math.max(0.35, value.ratio)) : 0.55,
  };
}

function restoreLayout(raw: string | null, durable = false): ConversationSurfaces | null {
  if (!raw || raw.length > 128_000) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || !Array.isArray(value.files)) return null;
    const layout = layoutOf(value);
    if (durable && layout.activeId === "browser") layout.activeId = "chat";
    return {
      ...layout,
      artifactId: value.artifactId === null ? null
        : layout.resourceId === "browser" || value.noPrimary === true ? undefined : layout.resourceId,
    };
  } catch { return null; }
}

export function readConversationSurfaces(scope: string, durable = false): ConversationSurfaces {
  try {
    const live = restoreLayout(sessionStorage.getItem(storageKey(scope)));
    if (live) return live;
  } catch { /* A blocked session store need not block the durable fallback. */ }
  return (durable && restoreLayout(loadConversationLayout(scope), true)) || DEFAULT_CONVERSATION_SURFACES;
}

function saveLayout(scope: string, state: ConversationSurfaces, projectId?: string) {
  const layout = {
    ...layoutOf(state),
    ...(state.artifactId === null ? { artifactId: null } : state.artifactId === undefined ? { noPrimary: true } : {}),
  };
  try { sessionStorage.setItem(storageKey(scope), JSON.stringify(layout)); } catch { /* In-memory fallback. */ }
  if (!projectId) return;
  // Only an already-open browser in this tab can resume its own view.
  // Never opt a new window into browser control, even on a narrow screen.
  if (layout.activeId === "browser") layout.activeId = "chat";
  const empty = !layout.files.length && !layout.previews.length && state.artifactId !== null &&
    layout.split && layout.ratio === DEFAULT_CONVERSATION_SURFACES.ratio;
  saveConversationLayout(scope, projectId, empty ? null : JSON.stringify(layout));
}

type ChatHistory = {
  userId: string;
  projectId: string;
  historyResolved?: boolean;
  conversations: readonly Pick<ConversationState,
    "localId" | "controllerId" | "unavailableControllerId" | "lifecycleStatus" | "remoteSummaryPending">[];
};
type Binding = { key: string; revoked?: boolean };

/** The layout follows the controller conversation even when a later login
 * assigns a new local chat id. Draft-only chats stay in the current window.
 * `onLost` hears of each chat the controller refuses while this page has it. */
export function useConversationSurfacesOwner(history?: ChatHistory | null, onLost?: (localId: string) => void) {
  const states = useRef(new Map<string, ConversationSurfaces>());
  const pendingViews = useRef(new Set<string>());
  const [revision, setRevision] = useState(0);
  const { userId, projectId, conversations, historyResolved = true } = history ?? {};
  const committed = useRef<{ bindings: Map<string, Binding>; historyResolved: boolean } | null>(null);
  // A waiting prompt can foreground Chat before its tab is opened. Resolve
  // those offscreen updates too, using only the current space's known chats.
  const { bindings, removed } = useMemo(() => {
    const saved = new Map<string, Binding>();
    const removed = new Set<string>();
    if (userId && projectId && conversations) {
      for (const chat of conversations) {
        if (chat.remoteSummaryPending) continue;
        const local = conversationSurfaceScope(userId, projectId, chat.localId);
        if (!local) continue;
        const previous = committed.current?.bindings.get(local);
        const remote = conversationSurfaceScope(userId, projectId, chat.controllerId);
        const key = remote && "controller:" + remote;
        const closed = chat.lifecycleStatus === "deleted" || chat.lifecycleStatus === "hidden";
        if (!key || closed) {
          // A placeholder with the same local id, or a gap in the list,
          // proves nothing.
          if (!historyResolved) continue;
          if (key) removed.add(key);
          else if (closed && previous) removed.add(previous.key);
          continue;
        }
        saved.set(local, previous?.key === key ? previous : { key });
      }
    }
    // Typing replaces the chat object. Keep file and preview openers stable
    // when every scope still has the exact same binding, including revocations.
    const current = committed.current?.bindings;
    if (current?.size === saved.size) {
      for (const [scope, binding] of saved) {
        if (current.get(scope) !== binding) return { bindings: saved, removed };
      }
      return { bindings: current, removed };
    }
    return { bindings: saved, removed };
  }, [userId, projectId, conversations, historyResolved]);
  const purged = useRef(new Set<string>());
  useLayoutEffect(() => {
    committed.current = { bindings, historyResolved };
    const lost = new Set([...removed].filter(key => !purged.current.has(key)));
    for (const key of lost) states.current.delete(key);
    forgetConversationLayouts(lost);
    purged.current = removed;
    return () => { committed.current = null; };
  }, [bindings, historyResolved, removed]);
  // The controller chat each one here was when this page last saw it.
  const lastIds = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    if (!userId || !projectId || !conversations) return;
    const refused = new Set<string>();
    for (const { localId, controllerId, unavailableControllerId: lost } of conversations) {
      const local = conversationSurfaceScope(userId, projectId, localId);
      if (!local) continue;
      if (controllerId) lastIds.current.set(local, controllerId);
      // The controller refused it while this page had it. The ID that a stored
      // draft kept of an earlier refusal proves nothing: that chat can be back.
      else if (lost && lastIds.current.get(local) === lost) {
        lastIds.current.delete(local);
        // Views opened beside a hidden chat, or one the list had not confirmed
        // yet, have only this key, and the new chat in its place reads it too.
        refused.add("draft:" + local);
        // The list can have it after all, when it was refused by mistake.
        if (!conversations.some(chat => chat.controllerId === lost)) {
          refused.add("controller:" + conversationSurfaceScope(userId, projectId, lost));
        }
        onLost?.(localId);
      }
    }
    if (!refused.size) return;
    for (const key of refused) states.current.delete(key);
    forgetConversationLayouts(refused);
    setRevision(value => value + 1);
  }, [userId, projectId, conversations, onLost]);

  const savedScope = useCallback((scope: string | null) => {
    const binding = scope && historyResolved ? bindings.get(scope) : null;
    return binding && !binding.revoked ? binding.key : null;
  }, [bindings, historyResolved]);
  const forgetSaved = useCallback((scope: string, expectedKey: string) => {
    const binding = bindings.get(scope);
    const live = committed.current;
    if (!binding || !live?.historyResolved || live.bindings.get(scope) !== binding || savedScope(scope) !== expectedKey) return;
    // Keep this binding closed against late updates until the chat is rebound.
    for (const entry of live.bindings.values()) {
      if (entry.key === expectedKey) entry.revoked = true;
    }
    states.current.delete(expectedKey);
    forgetConversationLayouts(new Set([expectedKey]));
    setRevision(value => value + 1);
  }, [bindings, savedScope]);
  // Keep draft keys distinct from legacy session entries indexed by local
  // id alone, which may have belonged to a different saved conversation.
  const localKey = useCallback((scope: string) => projectId ? "draft:" + scope : scope, [projectId]);

  const read = useCallback((scope: string | null) => {
    if (!scope) return DEFAULT_CONVERSATION_SURFACES;
    const binding = bindings.get(scope);
    if (binding?.revoked) return DEFAULT_CONVERSATION_SURFACES;
    const saved = binding?.key;
    const key = saved ?? localKey(scope);
    let state = states.current.get(key);
    if (!state) {
      state = readConversationSurfaces(key, Boolean(saved));
      // A person may open a file before their first message creates a chat.
      // An empty placeholder must never replace a recovered layout.
      if (saved && state === DEFAULT_CONVERSATION_SURFACES && pendingViews.current.has(scope)) {
        state = states.current.get(localKey(scope)) ?? state;
      }
      if (!saved && state !== DEFAULT_CONVERSATION_SURFACES) pendingViews.current.add(scope);
      states.current.set(key, state);
    }
    return state;
  }, [bindings, localKey]);

  useLayoutEffect(() => {
    if (!projectId) return;
    for (const scope of pendingViews.current) {
      const binding = bindings.get(scope);
      if (!binding || binding.revoked) continue;
      const saved = binding.key;
      const key = localKey(scope);
      const pending = states.current.get(key);
      if (pending && read(scope) === pending) saveLayout(saved, pending, projectId);
      pendingViews.current.delete(scope);
      states.current.delete(key);
      try { sessionStorage.removeItem(storageKey(key)); } catch { /* Storage unavailable. */ }
    }
  }, [bindings, localKey, projectId, read]);

  const update = useCallback((scope: string | null, change: (state: ConversationSurfaces) => ConversationSurfaces, options?: { transient?: boolean }) => {
    if (!scope) return;
    const binding = bindings.get(scope);
    if (binding?.revoked || committed.current?.bindings.get(scope) !== binding) return;
    const current = read(scope);
    const next = change(current);
    if (next === current) return;
    const saved = binding?.key;
    const key = saved ?? localKey(scope);
    states.current.set(key, next);
    if (!options?.transient) {
      if (!saved) pendingViews.current.add(scope);
      saveLayout(key, next, saved ? projectId : undefined);
    }
    setRevision(value => value + 1);
  }, [bindings, localKey, projectId, read]);
  return useMemo(() => ({ read, update, revision, savedScope, forgetSaved }), [read, update, revision, savedScope, forgetSaved]);
}

function rememberView(state: ConversationSurfaces, id: string) {
  return [id, ...(state.recentViews ?? []).filter(previous => previous !== id)].slice(0, MAX_FILES + MAX_SITE_PREVIEWS + 1);
}

export function selectConversationView(state: ConversationSurfaces, id: string): ConversationSurfaces {
  if (id === "chat") return state.activeId === id ? state : { ...state, activeId: id };
  // Merely revealing a browser (including an automatic approval prompt)
  // must not opt a split-view chat into browser control.
  const artifactId = id === "browser" ? (state.artifactId === null ? null : undefined) : id;
  if (state.activeId === id && state.artifactId === artifactId && !state.artifactPicked) return state;
  return { ...state, activeId: id, resourceId: id, artifactId, artifactPicked: false,
    artifactVersion: undefined, recentViews: rememberView(state, id) };
}

/** Choose a target without covering the transcript on a small screen. */
export function chooseConversationArtifact(state: ConversationSurfaces, id: string | null): ConversationSurfaces {
  if (id === null || id === "auto") {
    const artifactId = id === null ? null : state.resourceId === "browser" ? undefined : state.resourceId;
    return { ...state, artifactId, artifactPicked: false, artifactVersion: undefined };
  }
  if (id !== "browser" && !state.files.some(file => file.id === id) &&
      !state.previews.some(preview => preview.id === id)) return state;
  return { ...state, activeId: state.activeId === "chat" ? "chat" : id, resourceId: id,
    artifactId: id, artifactPicked: true, artifactVersion: undefined, recentViews: rememberView(state, id) };
}

/** Use the chosen revision as chat context without changing the open file or preview. */
export function chooseConversationVersion(state: ConversationSurfaces, id: string, version: ArtifactVersion): ConversationSurfaces {
  const file = state.files.some(item => item.id === id && id === `file:${item.path}`
    && isArtifactPath(item.path) && modelFormat(item.path) !== "usdz");
  const site = state.previews.some(item => item.id === id && isSitePreviewId(item.previewId)
    && id === sitePreviewViewId(item.previewId));
  if ((!file && !site) || !isArtifactVersion(version, site)) return state;
  return { ...chooseConversationArtifact(state, id), activeId: "chat",
    artifactVersion: { id, revision: version.revision, blobOid: version.blobOid,
      ...(site && { mapConfigPath: version.mapConfigPath }) } };
}

/** A browser prompt shows in Chat and in Browser: either stays in front, anything else gives way to Chat. */
export function showPromptView(state: ConversationSurfaces): ConversationSurfaces {
  return state.activeId === "chat" || state.activeId === "browser" ? state : selectConversationView(state, "chat");
}

export function openConversationFile(state: ConversationSurfaces, file: ConversationFileView): ConversationSurfaces {
  return {
    ...selectConversationView(state, file.id),
    files: state.files.some(item => item.id === file.id)
      ? state.files.map(item => item.id === file.id ? file : item)
      : [...state.files, file].slice(-MAX_FILES),
  };
}

/** A view closes independently of its file/draft. Select the next neighbor, then the previous. */
export function closeConversationFile(state: ConversationSurfaces, id: string, hasBrowser: boolean): ConversationSurfaces {
  const index = state.files.findIndex(file => file.id === id);
  if (index < 0) return state;
  const files = state.files.filter(file => file.id !== id);
  const nextId = files[Math.min(index, files.length - 1)]?.id ?? state.previews.at(-1)?.id ?? (hasBrowser ? "browser" : "chat");
  return {
    ...state, files,
    activeId: state.activeId === id ? nextId : state.activeId,
    resourceId: state.resourceId === id ? nextId : state.resourceId,
    artifactPicked: state.artifactId === id ? false : state.artifactPicked,
    artifactId: state.artifactId === id ? undefined : state.artifactId,
    artifactVersion: state.artifactVersion?.id === id ? undefined : state.artifactVersion,
  };
}

export function openConversationPreview(state: ConversationSurfaces, preview: { previewId: string; title: string }): ConversationSurfaces {
  if (!isSitePreviewId(preview.previewId)) return state;
  const view: ConversationSitePreviewView = {
    id: sitePreviewViewId(preview.previewId), previewId: preview.previewId, title: sitePreviewTitle(preview.title) || "Preview",
  };
  return {
    ...selectConversationView(state, view.id),
    previews: state.previews.some(item => item.id === view.id)
      ? state.previews.map(item => item.id === view.id ? { ...item, ...view } : item)
      : [...state.previews, view].slice(-MAX_SITE_PREVIEWS),
  };
}

/** Mirrors closeConversationFile: the next preview, then the previous, then the last file, Browser or Chat. */
export function closeConversationPreview(state: ConversationSurfaces, id: string, hasBrowser: boolean): ConversationSurfaces {
  const index = state.previews.findIndex(preview => preview.id === id);
  if (index < 0) return state;
  const previews = state.previews.filter(preview => preview.id !== id);
  const nextId = previews[Math.min(index, previews.length - 1)]?.id ?? state.files.at(-1)?.id ?? (hasBrowser ? "browser" : "chat");
  return {
    ...state, previews,
    activeId: state.activeId === id ? nextId : state.activeId,
    resourceId: state.resourceId === id ? nextId : state.resourceId,
    artifactPicked: state.artifactId === id ? false : state.artifactPicked,
    artifactId: state.artifactId === id ? undefined : state.artifactId,
    artifactVersion: state.artifactVersion?.id === id ? undefined : state.artifactVersion,
  };
}

/**
 * The person closed the Browser view (its browser goes on; the chat keeps the
 * view closed until the browser opens again). Chat comes forward when Browser
 * was in front, and the first file, then the first preview, takes its place
 * beside Chat. With neither, the choice stays Browser for its next open.
 */
export function closeConversationBrowser(state: ConversationSurfaces): ConversationSurfaces {
  const activeId = state.activeId === "browser" ? "chat" : state.activeId;
  const resourceId = state.resourceId === "browser"
    ? state.files[0]?.id ?? state.previews[0]?.id ?? "browser" : state.resourceId;
  const artifactId = state.artifactId === "browser" ? undefined : state.artifactId;
  const artifactPicked = state.artifactId === "browser" ? false : state.artifactPicked;
  return activeId === state.activeId && resourceId === state.resourceId && artifactId === state.artifactId
    ? state : { ...state, activeId, resourceId, artifactId, artifactPicked };
}

/**
 * The view shown beside Chat. A stored Browser choice with no browser open
 * falls back to the first file, then the first preview.
 */
export function conversationResourceId(state: ConversationSurfaces, hasBrowser: boolean): string {
  return state.resourceId === "browser" && !hasBrowser
    ? state.files[0]?.id ?? state.previews[0]?.id ?? "browser" : state.resourceId;
}

/**
 * The preview whose pane is on screen: the view beside Chat when it is a
 * preview, while the pane is split or that view is the active one.
 */
export function visibleSitePreviewId(state: ConversationSurfaces, view: { resourceId: string; activeId: string; split: boolean }): string | null {
  const preview = state.previews.find(item => item.id === view.resourceId);
  return preview && (view.split || view.activeId === preview.id) ? preview.previewId : null;
}

export function conversationFileLabel(file: ConversationFileView, files: ConversationFileView[]): string {
  const name = file.path.split("/").pop() ?? file.path;
  const duplicate = files.some(other => other.id !== file.id && other.path.split("/").pop() === name);
  return duplicate ? `${name} · ${file.path.slice(0, -name.length).replace(/\/$/, "") || "."}` : name;
}
