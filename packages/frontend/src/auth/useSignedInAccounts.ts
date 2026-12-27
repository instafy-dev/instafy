import { useEffect, useState } from "react";
import { observeSignedInAccounts, type StudioAccount } from "./session";

const empty: StudioAccount[] = [];

export function useSignedInAccounts(enabled: boolean): StudioAccount[] {
  const [accounts, setAccounts] = useState(empty);
  useEffect(() => {
    if (!enabled) {
      setAccounts(empty);
      return;
    }
    return observeSignedInAccounts(next => {
      // Token rotation alone should not restart polls or dismiss the chooser.
      setAccounts(previous => previous.length === next.length && previous.every((item, index) =>
        item.slot === next[index].slot && item.userId === next[index].userId && item.email === next[index].email
      ) ? previous : next);
    });
  }, [enabled]);
  return enabled ? accounts : empty;
}
