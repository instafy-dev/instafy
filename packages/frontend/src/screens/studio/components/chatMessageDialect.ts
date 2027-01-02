import { isUUID } from "../../../utils/uuid";
import {
  resolveBuiltInAssistantHandle,
  resolveBuiltInAssistantMentionToken,
  type BuiltInAssistantMentionToken,
} from "../../../assistants/localBuiltInAssistantCatalog";

export type WorkspaceFileReferenceDescriptor = {
  path: string;
  raw: string;
  line?: number | null;
};

export type UrlReferenceDescriptor = {
  url: string;
  label: string;
};

export type GitHubReferenceDescriptor = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  kind: "pull" | "issue";
};

export type ConversationReferenceDescriptor = {
  kind: "conversation" | "thread" | "message";
  raw: string;
  conversationId: string;
  connectedProjectId?: string;
  messageId?: string | null;
  label?: string | null;
};

export type TeamFlowLineDescriptor = {
  label: "Workstreams";
  references: ConversationReferenceDescriptor[];
};

export type ChatLineTokenChunk =
  | { type: "text"; value: string }
  | { type: "strong"; value: string }
  | { type: "emphasis"; value: string }
  | { type: "inline-code"; value: string }
  | { type: "assistant-mention"; value: BuiltInAssistantMentionToken }
  | { type: "agent-mention"; value: string }
  | { type: "workspace-file"; value: WorkspaceFileReferenceDescriptor }
  | { type: "conversation-reference"; value: ConversationReferenceDescriptor }
  | { type: "link"; value: UrlReferenceDescriptor }
  | { type: "github-reference"; value: GitHubReferenceDescriptor };

export type MessageListItem = {
  text: string;
  /** Nesting level: 0 for top-level items, 1 for their sublists, and so on. */
  depth: number;
  /** Marker style of THIS item's level (an ordered list may nest bullets). */
  ordered: boolean;
};

export type MessageContentBlock =
  | { kind: "paragraph"; line: string }
  | { kind: "heading"; level: number; line: string }
  | { kind: "list"; ordered: boolean; start?: number; items: MessageListItem[] }
  | { kind: "quote"; lines: string[] }
  | MessageTableBlock
  | {
      kind: "code";
      language: string | null;
      lines: string[];
      /** Set when the fence opened inside a list item's content, so the renderer can keep the item's indent. */
      inListItem?: boolean;
    };

const WORKSPACE_FILE_REFERENCE_REGEX =
  /^((?:\/workspace\/[^/\s<>"'`()]+\/)?[0-9A-Za-z_.-]+(?:\/[0-9A-Za-z_.-]+)*\.(?:markdown|md|json|tsx?|jsx?|ya?ml|toml|py|rs|css|html|txt|sh|sql))(?:#L(\d+)|:(\d+))?/;
// Model actions accept complete relative paths only. Never reinterpret part
// of a URL, a parent path or an archive name as a workspace model.
const MODEL_REFERENCE_REGEX =
  /^(?:\.\/)?([\w-][\w.-]*(?:\/[\w-][\w.-]*)*\.(?:glb|usdz))(?=$|[\s,;!)}\]'"\x60]|\.(?:$|\s))/i;
const URL_REFERENCE_REGEX = /^(https?:\/\/[^\s<>"'`]+)/i;
// Only the exact PR/issue page shape chips. Deeper paths (files, comments,
// diffs) and other GitHub pages keep their full URL rendering.
const GITHUB_REFERENCE_URL_REGEX =
  /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)\/(pull|issues)\/(\d+)$/i;
const URL_TRAILING_PUNCTUATION_REGEX = /[)\]}>.,!?;:'"`]+$/;
const TEAM_FLOW_LINE_PREFIX_REGEX =
  /^\s*(?:workstreams?|workstream refs?|lanes?|team|team flow|coordination|coordination flow|recovered team|existing team)\s*:\s*/i;
const TEAM_FLOW_SEPARATOR_TEXT_REGEX = /^[\s,;:·|/\\()[\]{}-]*$/;

function isChatTokenBoundaryChar(char: string | undefined): boolean {
  if (!char) {
    return true;
  }
  return !/[0-9A-Za-z_]/.test(char);
}

function normalizeWorkspaceFileReferencePath(candidate: string): string {
  const absoluteWorkspaceMatch = candidate.match(/^\/workspace\/[^/]+\/(.+)$/);
  if (absoluteWorkspaceMatch) {
    return absoluteWorkspaceMatch[1] ?? candidate;
  }
  return candidate;
}

function findAgentMentionAt(
  text: string,
  index: number,
  agentMentionHandles?: ReadonlySet<string> | null,
):
  | { type: "assistant-mention"; token: BuiltInAssistantMentionToken; end: number }
  | { type: "agent-mention"; token: string; end: number }
  | null {
  if (text[index] !== "@") {
    return null;
  }
  if (!isChatTokenBoundaryChar(text[index - 1])) {
    return null;
  }
  const match = text.slice(index).match(/^@([a-z0-9][a-z0-9_-]{0,19})/i);
  if (!match) {
    return null;
  }
  const normalizedHandle = (match[1] ?? "").trim().toLowerCase();
  if (!normalizedHandle) {
    return null;
  }
  const end = index + normalizedHandle.length + 1;
  if (!isChatTokenBoundaryChar(text[end])) {
    return null;
  }
  if (resolveBuiltInAssistantHandle(normalizedHandle)) {
    return {
      type: "assistant-mention",
      token: resolveBuiltInAssistantMentionToken(`@${normalizedHandle}`),
      end,
    };
  }
  if (agentMentionHandles && !agentMentionHandles.has(normalizedHandle)) {
    return null;
  }
  return { type: "agent-mention", token: `@${normalizedHandle}`, end };
}

export function findWorkspaceFileReferenceAt(
  text: string,
  index: number,
): { reference: WorkspaceFileReferenceDescriptor; end: number } | null {
  if (!isChatTokenBoundaryChar(text[index - 1])) {
    return null;
  }
  const slice = text.slice(index);
  const model = (!index || /[\s([{'"\x60]/.test(text[index - 1] ?? ""))
    ? slice.match(MODEL_REFERENCE_REGEX)
    : null;
  const match = model ?? slice.match(WORKSPACE_FILE_REFERENCE_REGEX);
  if (!match) {
    return null;
  }
  const raw = match[0];
  const path = normalizeWorkspaceFileReferencePath(match[1] ?? "");
  if (!path) {
    return null;
  }
  const lineCandidate = match[2] ?? match[3] ?? "";
  const lineValue = lineCandidate ? Number.parseInt(lineCandidate, 10) : Number.NaN;
  const line = Number.isFinite(lineValue) && lineValue > 0 ? lineValue : null;
  const end = index + raw.length;
  if (!isChatTokenBoundaryChar(text[end])) {
    return null;
  }
  return { reference: { path, raw, line }, end };
}

function sanitizeUrlCandidate(raw: string): string {
  let value = raw.trim();
  while (value) {
    const next = value.replace(URL_TRAILING_PUNCTUATION_REGEX, "");
    if (next === value) {
      break;
    }
    value = next;
  }
  return value;
}

export function parseGitHubReferenceUrl(url: string): GitHubReferenceDescriptor | null {
  const match = url.match(GITHUB_REFERENCE_URL_REGEX);
  if (!match) {
    return null;
  }
  const owner = match[1] ?? "";
  const repo = match[2] ?? "";
  const number = Number.parseInt(match[4] ?? "", 10);
  if (!owner || !repo || !Number.isFinite(number) || number <= 0) {
    return null;
  }
  return {
    url,
    owner,
    repo,
    number,
    kind: (match[3] ?? "").toLowerCase() === "pull" ? "pull" : "issue",
  };
}

function findUrlAt(text: string, index: number): { reference: UrlReferenceDescriptor; end: number } | null {
  if (!isChatTokenBoundaryChar(text[index - 1])) {
    return null;
  }
  const prefix = text.slice(index, index + 8).toLowerCase();
  if (!prefix.startsWith("http://") && !prefix.startsWith("https://")) {
    return null;
  }
  const match = text.slice(index).match(URL_REFERENCE_REGEX);
  if (!match) {
    return null;
  }
  const raw = match[1] ?? "";
  const url = sanitizeUrlCandidate(raw);
  if (!url) {
    return null;
  }
  return { reference: { url, label: url }, end: index + url.length };
}

// Models write `[file](file)` or `[`file`](`file`)` for a workspace file.
// Unwrap the destination to the bare path the other file rules already chip.
function unwrapMarkdownLinkDestination(raw: string): string {
  let value = raw.trim();
  const codeMatch = value.match(/^(`+)([^`]+)\1$/);
  if (codeMatch) {
    value = (codeMatch[2] ?? "").trim();
  }
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1).trim();
  }
  if (value.startsWith("./")) {
    value = value.slice(2);
  }
  return value;
}

// Link text keeps its brackets balanced, as in "[`arr[0]`](...)". An
// unbalanced label means this '[' is not the link's own opener, as in
// "[x] Created [notes.md](notes.md)", so the scan should reach the real one.
function markdownLinkLabelHasBalancedBrackets(label: string): boolean {
  let depth = 0;
  for (const char of label) {
    if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
}

function findMarkdownLinkAt(
  text: string,
  index: number,
):
  | { kind: "link"; reference: UrlReferenceDescriptor; end: number }
  | { kind: "workspace-file"; reference: WorkspaceFileReferenceDescriptor; end: number }
  | null {
  if (text[index] !== "[" || text[index + 1] === "[" || text[index - 1] === "!") {
    return null;
  }
  const labelEnd = text.indexOf("](", index + 1);
  if (labelEnd <= index + 1) {
    return null;
  }
  const label = text.slice(index + 1, labelEnd).trim();
  if (!label || label.includes("\n") || !markdownLinkLabelHasBalancedBrackets(label)) {
    return null;
  }
  const urlStart = labelEnd + 2;
  const urlEnd = text.indexOf(")", urlStart);
  if (urlEnd <= urlStart) {
    return null;
  }
  const rawUrl = text.slice(urlStart, urlEnd).trim();
  const normalizedPrefix = rawUrl.slice(0, 8).toLowerCase();
  if (!normalizedPrefix.startsWith("http://") && !normalizedPrefix.startsWith("https://")) {
    // The chip names the file from the destination, so a label cannot hide
    // which file opens.
    const destination = unwrapMarkdownLinkDestination(rawUrl);
    const fileMatch = findWorkspaceFileReferenceAt(destination, 0);
    if (!fileMatch || fileMatch.end !== destination.length) {
      return null;
    }
    return { kind: "workspace-file", reference: fileMatch.reference, end: urlEnd + 1 };
  }
  const url = sanitizeUrlCandidate(rawUrl);
  if (!url) {
    return null;
  }
  return { kind: "link", reference: { url, label }, end: urlEnd + 1 };
}

function findInlineCodeAt(text: string, index: number): { value: string; end: number } | null {
  if (text[index] !== "`") {
    return null;
  }
  const markerMatch = text.slice(index).match(/^`+/);
  const marker = markerMatch?.[0] ?? "";
  if (!marker) {
    return null;
  }
  const contentStart = index + marker.length;
  const contentEnd = text.indexOf(marker, contentStart);
  if (contentEnd < 0) {
    return null;
  }
  return {
    value: text.slice(contentStart, contentEnd),
    end: contentEnd + marker.length,
  };
}

function inlineCodeSpanLooksMalformed(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  if (/\b(?:inspected paths|likely impact|scheduling):/i.test(trimmed)) {
    return true;
  }
  if (trimmed.length >= 80 && /\b(?:evidence|runtime|source):/i.test(trimmed)) {
    return true;
  }
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  return wordCount >= 10 && /[.!?]\s+\S/.test(trimmed);
}

function findEmphasisAt(text: string, index: number, endsDraft: boolean) {
  if (text[index] !== "*" || text[index - 1] === "*" || text[index - 1] === "\\") return null;
  const marker = text[index + 1] === "*" ? "**" : "*";
  const start = index + marker.length;
  const close = text.indexOf(marker, start);
  const partial = close < 0;
  if (partial && !endsDraft) return null;
  // Do not guess emphasis in globs, powers or multiplication.
  if (partial || marker === "*") {
    if (index && !/[\s([{"'“‘]/.test(text[index - 1])) return null;
    if (/[./*]/.test(text[start] ?? "")) return null;
    if (!partial && (!isChatTokenBoundaryChar(text[close + 1]) || text[close + 1] === "*")) return null;
  }
  // Draft snapshots can split either end of **a title** between the two
  // stars. Only the unfinished line can borrow a closing marker.
  const value = partial ? text.slice(start).replace(/\*$/, "") : text.slice(start, close);
  if (/^\s/.test(value)) return null;
  if (partial ? /[\n*]/.test(value) : !value || /\s$/.test(value)) return null;
  return {
    token: { type: marker === "**" ? "strong" : "emphasis", value } as const,
    end: partial ? text.length : close + marker.length,
  };
}

function findConversationReferenceAt(
  text: string,
  index: number,
): { reference: ConversationReferenceDescriptor; end: number } | null {
  if (text[index] !== "[" || text[index + 1] !== "[") {
    return null;
  }

  const end = text.indexOf("]]", index + 2);
  if (end < 0) {
    return null;
  }

  const raw = text.slice(index, end + 2);
  const inner = text.slice(index + 2, end).trim();
  const separatorIndex = inner.indexOf(":");
  if (separatorIndex <= 0) {
    return null;
  }

  const kind = inner.slice(0, separatorIndex).trim().toLowerCase();
  if (kind !== "conversation" && kind !== "thread" && kind !== "message") {
    return null;
  }

  const rest = inner.slice(separatorIndex + 1);
  const labelSeparatorIndex = rest.indexOf("|");
  const target = (labelSeparatorIndex >= 0 ? rest.slice(0, labelSeparatorIndex) : rest).trim();
  const label =
    labelSeparatorIndex >= 0
      ? (() => {
          const next = rest.slice(labelSeparatorIndex + 1).trim();
          return next.length > 0 ? next : null;
        })()
      : null;
  if (!target) {
    return null;
  }

  if (kind === "conversation" && target.includes("/")) {
    const [space, chat, extra] = target.split("/");
    if (extra !== undefined || !isUUID(space) || !isUUID(chat)) return null;
    return {
      reference: { kind, raw, connectedProjectId: space.trim().toLowerCase(), conversationId: chat.trim().toLowerCase(), label },
      end: end + 2,
    };
  }
  if (kind === "conversation" || kind === "thread") {
    return {
      reference: {
        kind,
        raw,
        conversationId: target,
        label,
      },
      end: end + 2,
    };
  }

  const messageSeparatorIndex = target.indexOf("/");
  if (messageSeparatorIndex <= 0 || messageSeparatorIndex >= target.length - 1) {
    return null;
  }

  const conversationId = target.slice(0, messageSeparatorIndex).trim();
  const messageId = target.slice(messageSeparatorIndex + 1).trim();
  if (!conversationId || !messageId) {
    return null;
  }

  return {
    reference: {
      kind,
      raw,
      conversationId,
      messageId,
      label,
    },
    end: end + 2,
  };
}

export function tokenizeChatLine(
  text: string,
  agentMentionHandles?: ReadonlySet<string> | null,
  endsDraft = false,
): ChatLineTokenChunk[] {
  if (!text) {
    return [];
  }
  const tokens: ChatLineTokenChunk[] = [];
  let cursor = 0;
  let index = 0;

  while (index < text.length) {
    const inlineCodeMatch = findInlineCodeAt(text, index);
    if (inlineCodeMatch) {
      if (inlineCodeSpanLooksMalformed(inlineCodeMatch.value)) {
        if (index > cursor) {
          tokens.push({ type: "text", value: text.slice(cursor, index) });
        }
        index += 1;
        cursor = index;
        continue;
      }
      if (index > cursor) {
        tokens.push({ type: "text", value: text.slice(cursor, index) });
      }
      const inlineCodeValue = inlineCodeMatch.value.trim();
      const fileMatch = findWorkspaceFileReferenceAt(inlineCodeValue, 0);
      if (fileMatch && fileMatch.end === inlineCodeValue.length) {
        tokens.push({ type: "workspace-file", value: fileMatch.reference });
      } else {
        tokens.push({ type: "inline-code", value: inlineCodeMatch.value });
      }
      index = inlineCodeMatch.end;
      cursor = index;
      continue;
    }

    const emphasis = findEmphasisAt(text, index, endsDraft);
    if (emphasis) {
      if (index > cursor) {
        tokens.push({ type: "text", value: text.slice(cursor, index) });
      }
      if (emphasis.token.value) tokens.push(emphasis.token);
      index = emphasis.end;
      cursor = index;
      continue;
    }

    const conversationReferenceMatch = findConversationReferenceAt(text, index);
    if (conversationReferenceMatch) {
      if (index > cursor) {
        tokens.push({ type: "text", value: text.slice(cursor, index) });
      }
      tokens.push({ type: "conversation-reference", value: conversationReferenceMatch.reference });
      index = conversationReferenceMatch.end;
      cursor = index;
      continue;
    }

    const markdownLinkMatch = findMarkdownLinkAt(text, index);
    if (markdownLinkMatch) {
      if (index > cursor) {
        tokens.push({ type: "text", value: text.slice(cursor, index) });
      }
      if (markdownLinkMatch.kind === "workspace-file") {
        tokens.push({ type: "workspace-file", value: markdownLinkMatch.reference });
      } else {
        tokens.push({ type: "link", value: markdownLinkMatch.reference });
      }
      index = markdownLinkMatch.end;
      cursor = index;
      continue;
    }

    const urlMatch = findUrlAt(text, index);
    if (urlMatch) {
      if (index > cursor) {
        tokens.push({ type: "text", value: text.slice(cursor, index) });
      }
      const githubReference = parseGitHubReferenceUrl(urlMatch.reference.url);
      if (githubReference) {
        tokens.push({ type: "github-reference", value: githubReference });
      } else {
        tokens.push({ type: "link", value: urlMatch.reference });
      }
      index = urlMatch.end;
      cursor = index;
      continue;
    }

    const fileMatch = findWorkspaceFileReferenceAt(text, index);
    if (fileMatch) {
      if (index > cursor) {
        tokens.push({ type: "text", value: text.slice(cursor, index) });
      }
      tokens.push({ type: "workspace-file", value: fileMatch.reference });
      index = fileMatch.end;
      cursor = index;
      continue;
    }

    if (text[index] === "@") {
      const mention = findAgentMentionAt(text, index, agentMentionHandles);
      if (mention) {
        if (index > cursor) {
          tokens.push({ type: "text", value: text.slice(cursor, index) });
        }
        if (mention.type === "assistant-mention") {
          tokens.push({ type: "assistant-mention", value: mention.token });
        } else {
          tokens.push({ type: "agent-mention", value: mention.token });
        }
        index = mention.end;
        cursor = index;
        continue;
      }
    }

    index += 1;
  }

  if (cursor < text.length) {
    tokens.push({ type: "text", value: text.slice(cursor) });
  }

  return tokens;
}

/** Only combine adjacent connected sources. Prose and sentence boundaries end the run. */
export function connectedSourceRun(tokens: ChatLineTokenChunk[], start: number) {
  const references: ConversationReferenceDescriptor[] = [];
  let end = start;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (token?.type !== "conversation-reference" || !token.value.connectedProjectId) break;
    references.push(token.value);
    end = i;
    const separator = tokens[i + 1];
    if (separator?.type === "text" && /^\s*[,·]?\s*$/u.test(separator.value)) i++;
  }
  // Keep a pair one click away. Folding it would still require two controls.
  return references.length > 2 ? { references, end } : null;
}

export function parseTeamFlowLine(line: string, ownMessage = false): TeamFlowLineDescriptor | null {
  const prefixMatch = line.match(TEAM_FLOW_LINE_PREFIX_REGEX);
  // Only fold a bare list when nothing would be dropped from the sentence.
  if (!prefixMatch && !(ownMessage && line.trimStart().startsWith("[[") && line.trimEnd().endsWith("]]"))) {
    return null;
  }
  const body = line.slice(prefixMatch?.[0].length ?? 0);
  if (!body.trim()) {
    return null;
  }

  const tokens = tokenizeChatLine(body);
  const references: ConversationReferenceDescriptor[] = [];
  let separatorText = "";
  for (const token of tokens) {
    if (token.type === "conversation-reference") {
      references.push(token.value);
      continue;
    }
    if (token.type === "text") {
      separatorText += token.value;
      continue;
    }
    return null;
  }

  const separators = ownMessage ? /^[\s,;·|]*$/ : TEAM_FLOW_SEPARATOR_TEXT_REGEX;
  if (references.length < 2 || !separators.test(separatorText)) {
    return null;
  }

  return { label: "Workstreams", references };
}

type PendingCodeFence = {
  block: Extract<MessageContentBlock, { kind: "code" }>;
  marker: "`" | "~";
  markerLength: number;
  indent: number;
};

// CommonMark: the info string of a backtick fence may not contain backticks,
// a line like "```echo `hi` done```" is an inline code span, not a fence.
function parseCodeFenceOpening(line: string): PendingCodeFence | null {
  const match = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
  if (!match) {
    return null;
  }
  const marker = (match[2]?.charAt(0) ?? "`") as "`" | "~";
  const info = match[3] ?? "";
  if (marker === "`" && info.includes("`")) {
    return null;
  }
  const language = info.trim().split(/\s+/)[0] || null;
  return {
    block: { kind: "code", language, lines: [] },
    marker,
    markerLength: match[2]?.length ?? 3,
    indent: match[1]?.length ?? 0,
  };
}

function isCodeFenceClosing(line: string, fence: PendingCodeFence): boolean {
  const match = line.match(/^\s*(`{3,}|~{3,})\s*$/);
  if (!match) {
    return false;
  }
  const run = match[1] ?? "";
  return run.charAt(0) === fence.marker && run.length >= fence.markerLength;
}

// CommonMark strips up to the opening fence's indentation from content lines,
// so a fence indented inside a list item still yields unindented code.
function stripCodeFenceIndent(line: string, indent: number): string {
  let removed = 0;
  while (removed < indent && line.charAt(removed) === " ") {
    removed += 1;
  }
  return line.slice(removed);
}

export type MessageTableAlignment = "left" | "center" | "right" | null;

/** A GFM pipe table: a header row, a delimiter row, then body rows. */
export type MessageTableBlock = {
  kind: "table";
  align: MessageTableAlignment[];
  header: string[];
  rows: string[][];
};

/**
 * Splits a pipe-table row into its cells: one optional leading and trailing
 * pipe, `\|` as a literal pipe (inside code spans too, as in GFM), and bare
 * pipes inside `code spans` kept as text.
 * Returns null for a line with no cell separator at all.
 */
export function splitMessageTableRow(line: string): string[] | null {
  let text = line.trim();
  if (!text.includes("|")) return null;
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let codeTicks = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\" && text.charAt(index + 1) === "|") {
      cell += "|";
      index += 1;
      continue;
    }
    if (char === "`") {
      let run = 1;
      while (text.charAt(index + run) === "`") run += 1;
      if (codeTicks === 0) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      cell += "`".repeat(run);
      index += run - 1;
      continue;
    }
    if (char === "|" && codeTicks === 0) {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function parseMessageTableDelimiter(line: string): MessageTableAlignment[] | null {
  const cells = splitMessageTableRow(line);
  if (!cells || cells.length === 0) return null;
  const align: MessageTableAlignment[] = [];
  for (const cell of cells) {
    const match = cell.match(/^(:)?-+(:)?$/);
    if (!match) return null;
    align.push(match[1] && match[2] ? "center" : match[2] ? "right" : match[1] ? "left" : null);
  }
  return align;
}

// Include any blank lines between a leading fence and its first visible text.
export function draftCodeStart(text: string): number {
  const opening = text.match(/^\s*[`~][^\n]*\s*/)?.[0];
  return opening && parseCodeFenceOpening(opening.trimEnd()) ? opening.length : -1;
}

export function isPendingDraftMarker(text: string): boolean {
  const line = text.replace(/^(?:[ \t]*\r?\n)+/, "");
  if (/^[ \t]*(?:`{1,2}|~{1,2})$/.test(line) || draftCodeStart(line) === line.length) return true;
  // A bullet can arrive with just the opening stars of a bold title.
  return /^ {0,3}#{1,6}[ \t]*$/.test(line) || /^[ \t]*[-*](?:[ \t]+\*{1,2})?[ \t]*$/.test(line);
}

export function parseMessageContentBlocks(content: string, ownMessage = false, isReplyDraft = false): MessageContentBlock[] {
  const blocks: MessageContentBlock[] = [];
  let pendingList: Extract<MessageContentBlock, { kind: "list" }> | null = null;
  // Indentation of each open list level, innermost last; a deeper-indented
  // item opens a sublist, a shallower one returns to the matching ancestor.
  let pendingListIndentStack: number[] = [];
  // Flat-sublist leniency (#191). Real agent markdown writes
  //   "1. Persistent-context skills:" followed by UNINDENTED "- `autofix-x`: …"
  // bullets. CommonMark makes those a sibling bullet list, which renders as a
  // flat "1. • • • 2. • 3." sequence. A human reads them as the item's
  // sublist, so the parser does too, under one asymmetric, conservative rule:
  //   - a bullet item that directly follows an ORDERED item (no blank line)
  //     and is not indented enough to nest on its own becomes that item's
  //     sublist at depth + 1, whatever the item's trailing punctuation;
  //   - across exactly ONE blank line the same happens only when the ordered
  //     item ends with ":" (it announced a list), or a flat sublist is already
  //     open (a LOOSE flat sublist, blank lines between its own bullets,
  //     keeps nesting instead of splitting mid-list); without either, or after
  //     two blank lines, the bullets stay a sibling block as CommonMark says;
  //   - an ordered item after a bullet never nests this way, and the indented
  //     form keeps its existing, explicit nesting.
  // The virtual level lives on the indent stack like an indented one would, so
  // deeper indented bullets under a flat bullet still nest via indentation;
  // `flatSublistLevel` remembers its index so a following ordered item at the
  // parent's level can close it.
  let flatSublistLevel: number | null = null;
  let listSurvivesBlankLine = false;
  let pendingQuote: Extract<MessageContentBlock, { kind: "quote" }> | null = null;
  let pendingCode: PendingCodeFence | null = null;
  // CommonMark: consecutive non-blank paragraph lines are one paragraph, and only
  // a blank line (or a line another block type claims) starts a new one.
  // Lines accumulate here and join with "\n" on flush; `whitespace-pre-wrap`
  // in the renderer turns that embedded newline back into a soft line break
  // inside the single <p>, so a hard-wrapped source (a runbook, pasted docs)
  // no longer gets a `<p>` + `mt-2` per source line (#210).
  let pendingParagraph: string[] | null = null;
  // GFM pipe table: the paragraph's last line becomes the header when the next
  // line is a delimiter row with the same number of cells; rows follow until a
  // blank line or a line without a pipe. Agents answer "compare these" with
  // tables, and the chat showed them as raw pipes.
  let pendingTable: MessageTableBlock | null = null;

  const flushTable = () => {
    if (pendingTable) {
      blocks.push(pendingTable);
      pendingTable = null;
    }
  };
  const flushList = () => {
    if (pendingList) {
      blocks.push(pendingList);
      pendingList = null;
      pendingListIndentStack = [];
    }
    flatSublistLevel = null;
    listSurvivesBlankLine = false;
  };
  const flushQuote = () => {
    if (pendingQuote) {
      blocks.push(pendingQuote);
      pendingQuote = null;
    }
  };
  const flushCode = () => {
    if (pendingCode) {
      blocks.push(pendingCode.block);
      pendingCode = null;
    }
  };
  const flushParagraph = () => {
    if (pendingParagraph) {
      blocks.push({ kind: "paragraph", line: pendingParagraph.join("\n") });
      pendingParagraph = null;
    }
  };

  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index];
    const line = rawLine.trimEnd();
    if (pendingCode) {
      if (isCodeFenceClosing(line, pendingCode)) {
        flushCode();
      } else {
        pendingCode.block.lines.push(stripCodeFenceIndent(line, pendingCode.indent));
      }
      continue;
    }

    if (!line.trim()) {
      const lastListItem = pendingList?.items[pendingList.items.length - 1];
      if (
        pendingList?.ordered &&
        !listSurvivesBlankLine &&
        ((lastListItem?.ordered && lastListItem.text.endsWith(":")) || flatSublistLevel !== null)
      ) {
        // The item announced a list, or a flat sublist is already open: hold
        // the flush for one blank line and let the next line decide (see the
        // leniency rule above). Holding while a flat sublist is open keeps a
        // LOOSE flat sublist, one with a blank line between its own bullets,
        // not just before its first one, from splitting into a separate
        // sibling list mid-way through.
        listSurvivesBlankLine = true;
      } else {
        flushList();
      }
      flushQuote();
      flushParagraph();
      flushTable();
      continue;
    }

    // Leave the shimmer on the previous line until the new block has text.
    if (isReplyDraft && index === lines.length - 1) {
      if (isPendingDraftMarker(line)) break;
      // A word boundary can split "1. **Atlantic" or "**11. Atlantic" after
      // the number. Keep standalone answers and ordinary prose visible.
      const previous = pendingTable ?? pendingQuote ?? pendingList ?? blocks.at(-1);
      const marker = line.trimStart();
      if ((pendingParagraph || previous) && /^\*\*\d{1,3}[.)]?$/.test(marker)) break;
      const afterTitle = previous?.kind === "heading" ||
        (previous?.kind === "paragraph" && /^\*\*[^*\n]+\*\*$/.test(previous.line));
      if (!pendingParagraph && afterTitle && /^1(?:[.)](?:[ \t]+\*{1,2})?)?$/.test(marker)) break;
    }
    const heading = !ownMessage && line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/);
    if (heading) {
      flushList();
      flushQuote();
      flushParagraph();
      flushTable();
      blocks.push({ kind: "heading", level: heading[1].length, line: heading[2].replace(/\s+#+$/, "") });
      continue;
    }

    if (pendingTable) {
      const cells = splitMessageTableRow(line);
      if (cells) {
        const width = pendingTable.header.length;
        pendingTable.rows.push(
          Array.from({ length: width }, (_, index) => cells[index] ?? ""),
        );
        continue;
      }
      flushTable();
    }

    if (pendingParagraph && !listSurvivesBlankLine) {
      const headerLine = pendingParagraph[pendingParagraph.length - 1] ?? "";
      const header = splitMessageTableRow(headerLine);
      const align = header ? parseMessageTableDelimiter(line) : null;
      if (header && align && align.length === header.length) {
        pendingParagraph.pop();
        if (pendingParagraph.length === 0) pendingParagraph = null;
        flushParagraph();
        pendingTable = { kind: "table", align, header, rows: [] };
        continue;
      }
    }

    if (listSurvivesBlankLine) {
      listSurvivesBlankLine = false;
      // Only a bullet line may continue the held list across the blank line;
      // anything else gets the flush the blank line would have done.
      if (!/^\s*[-*]\s+\S/.test(line)) {
        flushList();
      }
    }

    const fenceOpening = parseCodeFenceOpening(line);
    if (fenceOpening) {
      // A fence opened while a list is still pending (or indented like list
      // content) belongs to that item; the renderer keeps the item's indent.
      if (pendingList !== null || fenceOpening.indent >= 2) {
        fenceOpening.block.inListItem = true;
      }
      flushList();
      flushQuote();
      flushParagraph();
      pendingCode = fenceOpening;
      continue;
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      flushList();
      flushParagraph();
      if (!pendingQuote) {
        pendingQuote = { kind: "quote", lines: [] };
      }
      pendingQuote.lines.push(quoteMatch[1] ?? "");
      continue;
    }

    const unorderedMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
    const orderedMatch = line.match(/^(\s*)(\d+)[.)]\s+(.+)$/);
    if (unorderedMatch || orderedMatch) {
      flushQuote();
      flushParagraph();
      const ordered = Boolean(orderedMatch);
      const indent = (orderedMatch?.[1] ?? unorderedMatch?.[1] ?? "").length;
      const item = (orderedMatch?.[3] ?? unorderedMatch?.[2] ?? "").trim();
      const start = orderedMatch ? Number.parseInt(orderedMatch[2] ?? "1", 10) : undefined;
      // Indented items nest inside the pending list instead of starting a
      // sibling block, so "1. step" followed by "   - detail" renders as an
      // ordered item with a bulleted sublist.
      const nestsInPendingList =
        pendingList !== null &&
        pendingListIndentStack.length > 0 &&
        indent >= (pendingListIndentStack[0] ?? 0) + 2;
      // Flat-sublist leniency (#191): an unindented bullet after an ordered
      // item, or while such a flat sublist is already open, nests instead of
      // starting a sibling block. Ordered items never take this path.
      const lastListItem = pendingList?.items[pendingList.items.length - 1];
      const nestsAsFlatSublist =
        pendingList !== null &&
        pendingList.ordered &&
        !ordered &&
        !nestsInPendingList &&
        (flatSublistLevel !== null || lastListItem?.ordered === true);
      if (
        !pendingList ||
        (!nestsInPendingList && !nestsAsFlatSublist && pendingList.ordered !== ordered)
      ) {
        flushList();
        pendingList = {
          kind: "list",
          ordered,
          start: ordered ? start : undefined,
          items: [],
        };
        pendingListIndentStack = [indent];
      } else {
        if (
          flatSublistLevel !== null &&
          ordered &&
          indent < (pendingListIndentStack[flatSublistLevel] ?? 0) + 2
        ) {
          // An ordered item back at the parent's level closes the flat sublist.
          pendingListIndentStack.length = flatSublistLevel;
          flatSublistLevel = null;
        }
        // Bullets never dedent past an open flat sublist: its level is where
        // they belong even though their indentation is the parent's.
        const shallowestLevel = flatSublistLevel !== null && !ordered ? flatSublistLevel + 1 : 1;
        while (
          pendingListIndentStack.length > shallowestLevel &&
          indent < (pendingListIndentStack[pendingListIndentStack.length - 1] ?? 0)
        ) {
          pendingListIndentStack.pop();
        }
        if (nestsAsFlatSublist && flatSublistLevel === null) {
          flatSublistLevel = pendingListIndentStack.length;
          pendingListIndentStack.push(indent);
        } else if (indent >= (pendingListIndentStack[pendingListIndentStack.length - 1] ?? 0) + 2) {
          pendingListIndentStack.push(indent);
        }
      }
      pendingList.items.push({
        text: item,
        depth: pendingListIndentStack.length - 1,
        ordered,
      });
      continue;
    }

    flushList();
    flushQuote();
    // A team-flow status line (see parseTeamFlowLine) is a synthesized,
    // self-contained line: it must stay its own block even with no blank
    // line around it, so the renderer's per-block `parseTeamFlowLine` check
    // still finds it instead of a merged, unparseable paragraph.
    if (parseTeamFlowLine(line, ownMessage)) {
      flushParagraph();
      blocks.push({ kind: "paragraph", line });
      continue;
    }
    if (pendingParagraph) {
      pendingParagraph.push(line);
    } else {
      pendingParagraph = [line];
    }
  }

  flushList();
  flushQuote();
  flushParagraph();
  flushTable();
  // Wait for content before moving the shimmer into an open fence.
  // Blank code lines have already been trimmed to empty strings.
  if (!isReplyDraft || pendingCode?.block.lines.some(Boolean)) flushCode();
  return blocks.length > 0 ? blocks : [{ kind: "paragraph", line: "" }];
}
