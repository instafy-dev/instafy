import { useCallback, useMemo, useRef, useState } from "react";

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
};
export type ConversationSurfaces = {
  activeId: string;
  resourceId: string;
  /** null pauses context. Only an explicit pause survives reloading the views. */
  artifactId?: string | null;
  artifactPicked?: boolean;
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
export function conversationSurfaceScope(userId: string | null, projectId: string | null, conversationId: string | null): string | null {
  return userId && projectId && conversationId ? JSON.stringify([userId, projectId, conversationId]) : null;
}

const storageKey = (scope: string) => `instafy:conversation-views:${scope}`;

export function readConversationSurfaces(scope: string): ConversationSurfaces {
  try {
    const value = JSON.parse(sessionStorage.getItem(storageKey(scope)) ?? "null");
    if (!value || !Array.isArray(value.files)) return DEFAULT_CONVERSATION_SURFACES;
    const files: ConversationFileView[] = value.files.filter((file: ConversationFileView) =>
      file && typeof file.path === "string" && file.path.length > 0 && file.id === `file:${file.path}`,
    ).slice(0, MAX_FILES).map((file: ConversationFileView) => ({
      id: file.id, path: file.path,
      ...(typeof file.line === "number" && Number.isFinite(file.line) ? { line: Math.max(1, Math.floor(file.line)) } : {}),
      ...(file.markdownView === "preview" || file.markdownView === "edit" ? { markdownView: file.markdownView } : {}),
    }));
    // Rebuilt field by field, so nothing but the id and title survives a reload.
    const previews: ConversationSitePreviewView[] = (Array.isArray(value.previews) ? value.previews : []).filter((preview: ConversationSitePreviewView) =>
      preview && isSitePreviewId(preview.previewId) && preview.id === sitePreviewViewId(preview.previewId)
      && typeof preview.title === "string" && sitePreviewTitle(preview.title).length > 0,
    ).slice(-MAX_SITE_PREVIEWS).map((preview: ConversationSitePreviewView) => ({
      id: preview.id, previewId: preview.previewId, title: sitePreviewTitle(preview.title),
    }));
    const valid = (id: string) => id === "browser" || files.some(file => file.id === id) || previews.some(preview => preview.id === id);
    const resourceId = valid(value.resourceId) ? value.resourceId : "browser";
    return {
      activeId: value.activeId === "chat" || valid(value.activeId) ? value.activeId : "chat",
      resourceId,
      artifactId: value.artifactId === null ? null : resourceId === "browser" ? undefined : resourceId,
      split: value.split !== false,
      ratio: typeof value.ratio === "number" && Number.isFinite(value.ratio) ? Math.min(0.7, Math.max(0.35, value.ratio)) : 0.55,
      files,
      previews,
    };
  } catch { return DEFAULT_CONVERSATION_SURFACES; }
}

/** Owned by WorkspaceTabsProvider. Only view references/preferences are persisted. */
export function useConversationSurfacesOwner() {
  const states = useRef(new Map<string, ConversationSurfaces>());
  const [revision, setRevision] = useState(0);
  const read = useCallback((scope: string | null) => {
    if (!scope) return DEFAULT_CONVERSATION_SURFACES;
    let state = states.current.get(scope);
    if (!state) {
      state = readConversationSurfaces(scope);
      states.current.set(scope, state);
    }
    return state;
  }, []);
  const update = useCallback((scope: string | null, change: (state: ConversationSurfaces) => ConversationSurfaces) => {
    if (!scope) return;
    const current = read(scope);
    const next = change(current);
    if (next === current) return;
    states.current.set(scope, next);
    // Restore the workspace layout, never a browser opt-in or browsing history.
    const layout = { ...next, artifactId: next.artifactId === null ? null : undefined,
      artifactPicked: undefined, recentViews: undefined };
    try { sessionStorage.setItem(storageKey(scope), JSON.stringify(layout)); } catch { /* session-only fallback */ }
    setRevision(value => value + 1);
  }, [read]);
  return useMemo(() => ({ read, update, revision }), [read, update, revision]);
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
  return { ...state, activeId: id, resourceId: id, artifactId, artifactPicked: false, recentViews: rememberView(state, id) };
}

/** Choose a target without covering the transcript on a small screen. */
export function chooseConversationArtifact(state: ConversationSurfaces, id: string | null): ConversationSurfaces {
  if (id === null || id === "auto") {
    const artifactId = id === null ? null : state.resourceId === "browser" ? undefined : state.resourceId;
    return { ...state, artifactId, artifactPicked: false };
  }
  if (id !== "browser" && !state.files.some(file => file.id === id) &&
      !state.previews.some(preview => preview.id === id)) return state;
  return { ...state, activeId: state.activeId === "chat" ? "chat" : id, resourceId: id,
    artifactId: id, artifactPicked: true, recentViews: rememberView(state, id) };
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
    artifactId: state.artifactId === id ? undefined : state.artifactId,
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
      ? state.previews.map(item => item.id === view.id ? view : item)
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
    artifactId: state.artifactId === id ? undefined : state.artifactId,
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
  return activeId === state.activeId && resourceId === state.resourceId && artifactId === state.artifactId
    ? state : { ...state, activeId, resourceId, artifactId };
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
