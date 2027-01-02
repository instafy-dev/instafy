import { useCallback, useEffect, useMemo, useSyncExternalStore, type SetStateAction } from "react";
import { isUuid, resolveClientMessageIdFromMetadata } from "../../../conversations/conversationMessageUtils";
import type { ChatMessage } from "../types";
import { queuedItemSentAs, readChatSendQueue, writeChatSendQueue, type QueuedChatSendItem } from "./chatSendQueueStorage";

const NOTHING_QUEUED: QueuedChatSendItem[] = [];
// Storage holds each chat's queue. This keeps its list the same object until
// it changes, and keeps one that storage has no room for.
const known = new Map<string, { stored: string; items: QueuedChatSendItem[] }>();
const listeners = new Set<() => void>();

function readStored(keys: readonly string[]): string {
  try {
    return keys.map((key) => window.localStorage.getItem(key) ?? "").join("\n");
  } catch {
    return "";
  }
}

function readQueue(keys: readonly string[]): QueuedChatSendItem[] {
  const stored = readStored(keys);
  const last = known.get(keys.join());
  if (last?.stored === stored) return last.items;
  // A window with an older version can put one back where it was. The first copy is the newest.
  const all = keys.flatMap(readChatSendQueue);
  const items = all.filter((item, index) => all.findIndex((other) => other.id === item.id) === index);
  known.set(keys.join(), { stored, items });
  return items;
}

function changeQueue(keys: readonly string[], change: SetStateAction<QueuedChatSendItem[]>) {
  const previous = readQueue(keys);
  const items = typeof change === "function" ? change(previous) : change;
  if (items === previous) return;
  const [key, ...older] = keys;
  if (writeChatSendQueue(key, items)) older.forEach((place) => writeChatSendQueue(place, []));
  known.set(keys.join(), { stored: readStored(keys), items });
  for (const listener of [...listeners]) listener();
}

/** Empties the queue of a chat that is no more, and gives back what waited in it. */
export function takeChatSendQueue(keys: readonly string[]): QueuedChatSendItem[] {
  const items = readQueue(keys);
  if (items.length) changeQueue(keys, []);
  return items;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window sends from the same queue.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** Leaves out what the controller has stored (under an id of its own, a UUID) and started a turn on. */
function withoutAnswered(items: QueuedChatSendItem[], messages: readonly ChatMessage[]): QueuedChatSendItem[] {
  const waits = (item: QueuedChatSendItem) => !messages.some(({ id, metadata }) =>
    isUuid(id) && Boolean(metadata?.runId ?? metadata?.run_id) &&
    resolveClientMessageIdFromMetadata(metadata ?? null) === queuedItemSentAs(item));
  return items.every(waits) ? items : items.filter(waits);
}

/**
 * The messages that wait on this device to go out in one chat: what the
 * server's queue could not take. `keys` are its places (chatSendQueueKeys),
 * the same array until the chat changes. `messages` are the chat's latest,
 * with those from the controller. The setter is that chat's for good.
 * A send outlives the panel it was made in, so one that ends once the person
 * has opened another chat still changes the queue of its own.
 */
export function useChatLocalSendQueue(keys: readonly string[] | null, messages: readonly ChatMessage[]) {
  // Changing the snapshot reader itself forces an extra storage check after
  // every render, including while typing. Always read live values when called.
  const getQueue = useCallback(() => keys ? readQueue(keys) : NOTHING_QUEUED, [keys]);
  const kept = useSyncExternalStore(subscribe, getQueue);
  const setQueue = useCallback((change: SetStateAction<QueuedChatSendItem[]>) => {
    if (keys) changeQueue(keys, change);
  }, [keys]);
  // The page that sent one can be gone before it hears so. Left waiting,
  // Send now would stop the turn that answers it.
  const queue = useMemo(() => withoutAnswered(kept, messages), [kept, messages]);
  useEffect(() => {
    if (queue !== kept) setQueue((items) => withoutAnswered(items, messages));
  }, [kept, messages, queue, setQueue]);
  return [queue, setQueue] as const;
}
