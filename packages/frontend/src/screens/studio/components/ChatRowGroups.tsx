import { useLayoutEffect, useRef, type JSX } from "react";
import { DeferredChatMessageRow } from "./DeferredChatMessageRow";

// A growing reply or an animated SVG invalidates its ancestors' layout.
// Keep the browser and React from walking thousands of siblings each frame.
const ROWS_PER_GROUP = 64;

type Membership = { next: number; ids: number[]; byKey: Map<string, number> };
type Group = { slot: number | string; children: JSX.Element[] };

// Live history corrections can reorder otherwise stable messages.
// Keep the longest nondecreasing subsequence of group indices so a moved row
// doesn't take its old group with it and remount unrelated controls.
function retainOrderedGroups(owners: (number | undefined)[]) {
  const tails: number[] = [];
  const previous: number[] = [];
  for (const [index, owner] of owners.entries()) {
    if (owner === undefined) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (owners[tails[mid]]! <= owner) low = mid + 1;
      else high = mid;
    }
    previous[index] = tails[low - 1] ?? -1;
    tails[low] = index;
  }
  let keep = tails[tails.length - 1];
  for (let i = owners.length - 1; i >= 0; i--) {
    if (i === keep) keep = previous[i];
    else owners[i] = undefined;
  }
}

export function ChatRowGroups({ rows, jobKeys }: { rows: JSX.Element[]; jobKeys: ReadonlySet<string> }) {
  const focused = useRef<string | null>(null);
  // Retain only the last committed membership. Keying groups by array index
  // would remount open disclosures and focused controls on a history prepend.
  const prior = useRef<Membership>({ next: 0, ids: [], byKey: new Map() });
  const previous = prior.current;
  const membership: Membership = { next: previous.next, ids: [], byKey: new Map() };
  const owners = rows.map(row => row.key === null ? undefined : previous.byKey.get(row.key));
  let last = -1;
  for (const owner of owners) {
    if (owner === undefined) continue;
    if (owner < last) {
      retainOrderedGroups(owners);
      break;
    }
    last = owner;
  }

  const lastIndex: number[] = [];
  owners.forEach((owner, index) => {
    if (owner !== undefined) lastIndex[owner] = index;
  });
  const groups: Group[] = [];
  const claimed = new Set<number>();
  let current: Group | undefined;
  let currentOwner: number | undefined;
  let firstMessageGroup: Group | undefined;
  for (const [index, row] of rows.entries()) {
    // A job can move to a newly loaded page when an earlier step arrives.
    // Move its keyed parent intact, including open details and pending actions.
    if (row.key !== null && jobKeys.has(row.key)) {
      const thread = { slot: `thread:${row.key}`, children: [row] };
      groups.push(thread);
      firstMessageGroup ??= thread;
      current = undefined;
      continue;
    }
    const owner = owners[index];
    // Allow a new divider or notice inside a full group without splitting it.
    const pastEnd = currentOwner === undefined || index > lastIndex[currentOwner];
    if (!current || (owner !== undefined && owner !== currentOwner) ||
        (current.children.length >= ROWS_PER_GROUP && pastEnd) ||
        current.children.length >= 2 * ROWS_PER_GROUP) {
      // A new thread or an expanded filter can split an existing group.
      // Reuse its identity only once and bound even an interior insertion.
      const id = owner === undefined || claimed.has(owner) ? membership.next++ : previous.ids[owner];
      if (owner !== undefined) claimed.add(owner);
      currentOwner = owner;
      current = { slot: membership.ids.length, children: [] };
      groups.push(current);
      membership.ids.push(id);
    }
    current.children.push(row);
    if (row.key !== null) membership.byKey.set(row.key, membership.ids.length - 1);
    // A group with a timeline divider alone has no sized shell to paint.
    if (!firstMessageGroup && row.type === DeferredChatMessageRow) firstMessageGroup = current;
  }
  // A thread inserted within a group or a large filter expansion splits
  // one wrapper in two. Keep its original DOM parent around the focused row.
  if (focused.current !== null) {
    const before = previous.byKey.get(focused.current);
    const after = membership.byKey.get(focused.current);
    if (before !== undefined && after !== undefined && membership.ids[after] >= previous.next) {
      const other = membership.ids.indexOf(previous.ids[before]);
      if (other !== -1) membership.ids[other] = membership.ids[after];
      membership.ids[after] = previous.ids[before];
    }
  }
  useLayoutEffect(() => { prior.current = membership; });
  return groups.map(group => (
    <div key={typeof group.slot === "number" ? membership.ids[group.slot] : group.slot}
      className="chat-row-group space-y-2.5"
      onFocusCapture={event => {
        focused.current = event.target.closest<HTMLElement>("[data-chat-scroll-message-id]")?.dataset.chatScrollMessageId ?? null;
      }}
      onBlurCapture={() => { focused.current = null; }}
      data-chat-first-message-group={group === firstMessageGroup || undefined}>
      {group.children}
    </div>
  ));
}
