const TYPING_TTL_MS = 3500;

/** Own the expiry timers for one conversation's typing channel. */
export function trackTypingPeers(onChange: (ids: string[]) => void) {
  const timers = new Map<string, number>();
  let disposed = false;
  const remove = (id: string) => {
    if (timers.delete(id)) onChange([...timers.keys()]);
  };

  return {
    update(id: string, typing: boolean) {
      if (disposed) return;
      const previous = timers.get(id);
      if (previous !== undefined) window.clearTimeout(previous);
      if (!typing) {
        remove(id);
        return;
      }
      // Repeated broadcasts extend the deadline without re-rendering the chat.
      timers.set(id, window.setTimeout(() => remove(id), TYPING_TTL_MS));
      if (previous === undefined) onChange([...timers.keys()]);
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    },
  };
}
