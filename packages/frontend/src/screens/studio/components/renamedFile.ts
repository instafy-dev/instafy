import type { ChatMessageFileChangeType } from "../types";

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * The lines of a file that a diff adds or removes whole, or null when the
 * diff is of anything else, or holds fewer lines than it says (cut short).
 */
export function wholeFileLines(diff: string): string[] | null {
  const lines = diff.split("\n");
  const start = lines.findIndex((line) => line.startsWith("@@ "));
  const header = start === -1 ? null : lines[start]!.match(HUNK_HEADER);
  if (!header) {
    return null;
  }
  const removed = Number(header[1] ?? 1);
  const added = Number(header[2] ?? 1);
  if (removed > 0 === added > 0) {
    return null;
  }
  const sign = added > 0 ? "+" : "-";
  const body = lines.slice(start + 1, start + 1 + added + removed);
  return body.length === added + removed && body.every((line) => line.startsWith(sign))
    ? body.map((line) => line.slice(1))
    : null;
}

// Comparing two files takes time and memory by the product of the lines that
// differ. Past this, the row says what it says of any two files.
const MAX_COMPARED_LINE_PAIRS = 4_000_000;

/** How many lines two files share, in the same order, or null when that takes too long to say. */
function sharedLineCount(before: string[], after: string[]): number | null {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  const same = start + before.length - beforeEnd;
  if ((beforeEnd - start) * (afterEnd - start) > MAX_COMPARED_LINE_PAIRS) {
    return null;
  }
  // The longest common subsequence of what is left, a row at a time.
  let row = new Uint32Array(afterEnd - start + 1);
  for (let i = start; i < beforeEnd; i += 1) {
    const next = new Uint32Array(row.length);
    for (let j = start; j < afterEnd; j += 1) {
      const at = j - start + 1;
      next[at] = before[i] === after[j] ? row[at - 1]! + 1 : Math.max(row[at]!, next[at - 1]!);
    }
    row = next;
  }
  return same + row[row.length - 1]!;
}

/** A file a change gave another name, and how many of its lines it changed. */
export interface RenamedFile {
  from: string;
  to: string;
  added: number;
  removed: number;
}

/**
 * The file a change gave another name, when that is all its two files are. A
 * save lists such a file twice, as one removed and one added. It counts as the
 * same file while at least half of the longer one's lines are the other's,
 * much as git tells a rename.
 */
export function renamedFile(
  files: ReadonlyArray<{ path: string; changeType: ChatMessageFileChangeType; lines: string[] | null }>,
): RenamedFile | null {
  const before = files.find((file) => file.changeType === "deleted");
  const after = files.find((file) => file.changeType === "created");
  if (files.length !== 2 || !before?.lines?.length || !after?.lines?.length) {
    return null;
  }
  const shared = sharedLineCount(before.lines, after.lines);
  if (shared === null || shared * 2 < Math.max(before.lines.length, after.lines.length)) {
    return null;
  }
  return {
    from: before.path,
    to: after.path,
    added: after.lines.length - shared,
    removed: before.lines.length - shared,
  };
}
