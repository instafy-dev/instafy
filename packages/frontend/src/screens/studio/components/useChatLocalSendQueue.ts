import { useCallback, useSyncExternalStore, type SetStateAction } from "react";
import { readChatSendQueue, writeChatSendQueue, type QueuedChatSendItem } from "./chatSendQueueStorage";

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
  // A window with an older version can put one back where it was.
  const items = [...new Map(keys.flatMap(readChatSendQueue).map((item) => [item.id, item])).values()];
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

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window sends from the same queue.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/**
 * The messages that wait on this device to go out in one chat: what the
 * server's queue could not take. `keys` are its places (chatSendQueueKeys),
 * the same array until the chat changes. The setter is that chat's for good.
 * A send outlives the panel it was made in, so one that ends once the person
 * has opened another chat still changes the queue of its own.
 */
export function useChatLocalSendQueue(keys: readonly string[] | null) {
  const queue = useSyncExternalStore(subscribe, () => (keys ? readQueue(keys) : NOTHING_QUEUED));
  const setQueue = useCallback((change: SetStateAction<QueuedChatSendItem[]>) => {
    if (keys) changeQueue(keys, change);
  }, [keys]);
  return [queue, setQueue] as const;
}
