import { useMemo, useState } from "react";
import { Button } from "../../components/Button";
import { isReviewDocument } from "./documentChangeReview";
import { Text } from "../../components/Text";
import { readFileVersion } from "../../screens/studio/components/fileVersionHistory";
import type { ArtifactChangeReviewProps } from "../frontendFeatureModule";
import { VersionPair } from "./VersionPair";

export default function DocumentChangeComparison(props: ArtifactChangeReviewProps) {
  return (
    <VersionPair {...props} read={readFileVersion}>
      {(before, after) => <DocumentComparison before={before.text} after={after.text} path={props.group.primaryPath} />}
    </VersionPair>
  );
}

interface DocumentComparisonProps {
  before: string;
  after: string | null;
  path: string;
  labels?: readonly [string, string];
}

export function DocumentComparison({ path, before, after, labels }: DocumentComparisonProps) {
  const [full, setFull] = useState(false);
  const separator = /\.csv$/i.test(path) ? "," : /\.tsv$/i.test(path) ? "\t" : null;
  const [first, second] = labels ?? ["Before", "After"];
  const canCompare = after !== null && isReviewDocument(path);
  const fullText = (label: string, value: string, opposite: string | null, later: boolean) => (
    <section className="min-w-0 space-y-1">
      {!labels && <h3 className="text-sm font-semibold">{label}</h3>}
      <pre tabIndex={0} aria-label={label + " text"}
        className="min-h-32 max-h-[28dvh] overflow-auto overscroll-contain whitespace-pre-wrap rounded-xl border border-slate-200/80 bg-slate-50 p-4 font-mono text-sm leading-6 text-midnight [overflow-wrap:anywhere] sm:min-h-56 sm:max-h-[50dvh] dark:border-[color:var(--color-studio-dark-divider)] dark:bg-[var(--color-studio-dark-active)] dark:text-slate-100">
        {opposite === null || opposite === value ? value || "Empty file" : highlight(value, opposite, later, true)}
      </pre>
    </section>
  );
  return <div className="min-w-0 space-y-2">
    {canCompare && <Button variant="ghost" size="sm" onPress={() => setFull(value => !value)}>
      {full ? "Show changes" : "Show full text"}
    </Button>}
    {!full && canCompare ? (
      <Changes before={before} after={after} separator={separator} labels={labels} />
    ) : (
      <div className={after === null ? "" : "grid gap-4 sm:grid-cols-2"}>
        {fullText(first, before, after, false)}
        {after !== null && fullText(second, after, before, true)}
      </div>
    )}
  </div>;
}

// The reader already limits bytes. Also bound the number of fields and DOM
// nodes: a small file can contain hundreds of thousands of empty rows.
const FIELD_LIMIT = 25_000;
const CHANGE_LIMIT = 60;
type Change = { before?: string; after?: string; oldRow?: number; newRow?: number; column?: string };

// Read quoted records, including embedded newlines and escaped quotes. On
// ambiguous input show the source text instead of guessing at cell boundaries.
function records(text: string, separator: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let fields = 0;
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  while (i < text.length) {
    if (++fields > FIELD_LIMIT) return null;
    const quoted = text[i] === '"';
    if (quoted) i++;
    const start = i;
    if (quoted) {
      while (i < text.length && (text[i] !== '"' || text[i + 1] === '"')) i += text[i] === '"' ? 2 : 1;
      if (i === text.length) return null;
      row.push(text.slice(start, i).replaceAll('""', '"'));
      i++;
    } else {
      while (i < text.length && text[i] !== separator && text[i] !== "\r" && text[i] !== "\n") {
        if (text[i] === '"') return null;
        i++;
      }
      row.push(text.slice(start, i));
    }
    if (text[i] === separator) {
      if (++i === text.length) row.push("");
      continue;
    }
    if (i < text.length && text[i] !== "\r" && text[i] !== "\n") return null;
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  return rows;
}

function lines(text: string) {
  const parts = text ? text.split(/\r\n?|\n/, FIELD_LIMIT + 1) : [];
  return parts.length <= FIELD_LIMIT ? parts.map(line => [line]) : null;
}

function sameRow(a: string[] | undefined, b: string[] | undefined) {
  return !!a && !!b && a.length === b.length && a.every((value, i) => value === b[i]);
}

// Resynchronize at nearby intact rows after insertions and deletions. A
// bounded lookahead avoids building a quadratic diff matrix on the UI thread.
function compare(before: string, after: string, separator: string | null) {
  const changes: Change[] = [];
  if (before === after) return { changes, table: false, note: "" };
  const left = separator ? records(before, separator) : null;
  const right = separator ? records(after, separator) : null;
  const table = !!left && !!right;
  const a = table ? left : lines(before);
  const b = table ? right : lines(after);
  if (!a || !b) {
    changes.push({ before, after });
    return { changes, table: false, note: "Large document. Showing an excerpt around the first change." };
  }
  let i = 0, j = 0;
  while ((i < a.length || j < b.length) && changes.length <= CHANGE_LIMIT) {
    if (sameRow(a[i], b[j])) {
      i++;
      j++;
      continue;
    }
    let old: string[] | undefined = a[i], next: string[] | undefined = b[j];
    if (old && next) {
      for (let k = 1; k <= 16; k++) {
        if (sameRow(old, b[j + k])) { old = undefined; break; }
        if (sameRow(a[i + k], next)) { next = undefined; break; }
      }
    }
    for (let col = 0; col < Math.max(old?.length ?? 0, next?.length ?? 0) && changes.length <= CHANGE_LIMIT; col++) {
      if (old?.[col] === next?.[col]) continue;
      const title = table && i > 0 && j > 0 && a[0][col] === b[0][col] ? a[0][col] : "";
      changes.push({
        before: old?.[col], after: next?.[col], oldRow: i + 1, newRow: j + 1,
        column: table ? `Column ${col + 1}` + (title && /\p{L}/u.test(title) ? ` · ${title.slice(0, 60)}` : "") : undefined,
      });
    }
    if (old) i++;
    if (next) j++;
  }
  const note = separator && !table ? "Showing plain text because the table is too large or its quoting is invalid." : "";
  return { changes, table, note };
}

function highlight(value: string, other = "", after: boolean, full = false) {
  if (!value) return <Text as="span" variant="bodyCompact" tone="muted">Empty</Text>;
  let start = 0, end = value.length, j = other.length;
  while (start < end && value[start] === other[start]) start++;
  while (end > start && j > start && value[end - 1] === other[j - 1]) { end--; j--; }
  // Keep the changed word intact, but never expand an enormous unbroken
  // string so far that its actual edit falls outside the excerpt.
  const word = /[\p{L}\p{N}]/u;
  const first = Math.max(0, start - 32), last = Math.min(value.length, end + 32);
  if (word.test(value[start] ?? "")) while (start > first && word.test(value[start - 1])) start--;
  if (word.test(value[end - 1] ?? "")) while (end < last && word.test(value[end])) end++;
  if (start && /[\uD800-\uDBFF]/.test(value[start - 1])) start--;
  if (end < value.length && /[\uDC00-\uDFFF]/.test(value[end])) end++;
  const context = full ? value.length : 100;
  const limit = full ? value.length : 360;
  return <>
    {start > context && "…"}{value.slice(Math.max(0, start - context), start)}
    {end > start && <mark className={after
      ? "rounded-sm bg-emerald-100 text-emerald-950 dark:bg-emerald-400/25 dark:text-emerald-100"
      : "rounded-sm bg-rose-100 text-rose-950 dark:bg-rose-400/25 dark:text-rose-100"}>
      {value.slice(start, Math.min(end, start + limit))}{end - start > limit && "…"}
    </mark>}
    {value.slice(end, end + context)}{value.length - end > context && "…"}
  </>;
}

function Changes({ before, after, separator, labels }: {
  before: string; after: string; separator: string | null; labels?: readonly [string, string];
}) {
  const { changes, table, note } = useMemo(() => compare(before, after, separator), [before, after, separator]);
  if (!changes.length) return <Text variant="bodyCompact" tone="muted">
    {before === after ? "No changes." : table ? "Only table formatting changed." : "Only line endings changed."}
  </Text>;
  const unit = table ? "Row" : "Line";
  return (
    <div className="min-w-0 space-y-2">
      {note && <Text variant="bodyCompact" tone="muted">{note}</Text>}
      {changes.length > CHANGE_LIMIT && <Text variant="bodyCompact" tone="muted">Showing the first {CHANGE_LIMIT} changes.</Text>}
      <ol tabIndex={0} aria-label={table ? "Cell changes" : "Text changes"}
        className="max-h-[55dvh] divide-y divide-slate-200 overflow-auto overscroll-contain rounded-xl border border-slate-200 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-500 dark:divide-white/10 dark:border-white/10">
        {changes.slice(0, CHANGE_LIMIT).map(({ before, after, oldRow, newRow, column }, index) => (
          <li key={index} className="grid min-w-0 gap-2 p-3 [overflow-wrap:anywhere] sm:grid-cols-2 sm:gap-x-5 sm:p-4">
            {column && <Text variant="captionStrong" tone="primary" className="sm:col-span-2">{column}</Text>}
            {before !== undefined && <div className="min-w-0 space-y-1">
              <Text variant="caption" tone="muted">{labels?.[0] ?? (after === undefined ? "Removed" : "Before")}{oldRow && ` · ${unit} ${oldRow}`}</Text>
              <Text as="pre" variant="bodyCompact" tone="primary" className="whitespace-pre-wrap font-sans">{highlight(before, after, false)}</Text>
            </div>}
            {after !== undefined && <div className="min-w-0 space-y-1 sm:col-start-2">
              <Text variant="caption" tone="muted">{labels?.[1] ?? (before === undefined ? "Added" : "After")}{newRow && ` · ${unit} ${newRow}`}</Text>
              <Text as="pre" variant="bodyCompact" tone="primary" className="whitespace-pre-wrap font-sans">{highlight(after, before, true)}</Text>
            </div>}
          </li>
        ))}
      </ol>
    </div>
  );
}
