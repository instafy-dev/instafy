import { createContext, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { MessageSelectionReplyContext } from "./messageSelectionReply";
import type { SentPageAttachmentInfo } from "./sentPageAttachment";

export type PendingChatImageAttachment = {
  id: string;
  file: File;
  /** An object URL for an image; empty for a sent page. */
  previewUrl: string;
  /** An upload already carrying this file cannot be removed from the tray. */
  sending?: boolean;
  /** A masked Markdown copy staged by Send page to Octo, sent as a file attachment. */
  page?: SentPageAttachmentInfo;
};

export function revokeAttachmentPreview(previewUrl: string) {
  if (!previewUrl) return;
  try { URL.revokeObjectURL(previewUrl); } catch { /* Already released by the browser. */ }
}

const EMPTY_ATTACHMENTS: PendingChatImageAttachment[] = [];

/** Files and quoted sources remain in session memory, scoped to an account and each chat's draft key. */
class ChatAttachmentDraftStore {
  private drafts = new Map<string, PendingChatImageAttachment[]>();
  private replies = new Map<string, MessageSelectionReplyContext>();
  private listeners = new Set<() => void>();
  private released = false;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.drafts;
  getPendingState = () => {
    for (const files of this.drafts.values()) {
      if (files.some(file => file.sending)) return "sending";
    }
    return this.drafts.size || this.replies.size ? "staged" : null;
  };
  get = (key: string) => this.drafts.get(key) ?? EMPTY_ATTACHMENTS;
  update = (key: string, update: (previous: PendingChatImageAttachment[]) => PendingChatImageAttachment[]) => {
    const previous = this.get(key);
    const next = update(previous);
    // A callback from an old account must not retain newly created previews.
    if (this.released) {
      for (const item of next) revokeAttachmentPreview(item.previewUrl);
      return;
    }
    if (next === previous) return;
    this.drafts = new Map(this.drafts);
    if (next.length) this.drafts.set(key, next);
    else this.drafts.delete(key);
    this.listeners.forEach(listener => listener());
  };
  getReply(key: string) { return this.replies.get(key) ?? null; }
  setReply(key: string, context: MessageSelectionReplyContext | null) {
    if (this.released) return;
    if (context) this.replies.set(key, context);
    else this.replies.delete(key);
    this.listeners.forEach(listener => listener());
  }
  retain = () => { this.released = false; };
  release = () => {
    this.released = true;
    this.replies.clear();
    for (const attachments of this.drafts.values()) {
      for (const item of attachments) revokeAttachmentPreview(item.previewUrl);
    }
    this.drafts = new Map();
  };
}

const Context = createContext<ChatAttachmentDraftStore | null>(null);
const noAttachments = () => null;
const subscribeEmpty = () => () => {};

/** Unlike text drafts, unsent files and reply sources cannot survive a reload. */
export function usePendingChatAttachments() {
  const store = useContext(Context);
  const getCurrent = store?.getPendingState ?? noAttachments;
  const state = useSyncExternalStore(store?.subscribe ?? subscribeEmpty, getCurrent, noAttachments);
  return { state, getCurrent };
}

function useOwnedAttachmentDrafts() {
  const [store] = useState(() => new ChatAttachmentDraftStore());
  useLayoutEffect(() => {
    store.retain();
    return store.release;
  }, [store]);
  return store;
}

/** Mount below Studio's account key, above panels that come and go during navigation. */
export function ChatAttachmentDraftsProvider({ children }: { children: ReactNode }) {
  const store = useOwnedAttachmentDrafts();
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

export function useChatAttachmentDrafts(draftKey: string) {
  const shared = useContext(Context);
  const local = useOwnedAttachmentDrafts();
  const store = shared ?? local;
  const drafts = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Keep the ref bound to the originating draft even if a send finishes
  // after a panel change. The composer text drives rendering as before.
  const pendingReplyContextRef = useMemo(() => ({
    get current() { return store.getReply(draftKey); },
    set current(context) { store.setReply(draftKey, context); },
  }), [store, draftKey]);
  return { drafts, store, pendingReplyContextRef };
}
