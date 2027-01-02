import { observeChatMotion } from "../../../components/observeChatMotion";
import { openInCodePanel } from "./openInCodePanel";
import { modelFormat } from "../../../ar/modelFile";
import { ChatModelReference } from "./ChatModelReference";
import { ARTIFACT_ICON, ChatArtifactCard, ChatArtifactChevron, fileReferenceClass } from "./ChatArtifactCard";
import { useConversationFileOpener } from "../../../workspace/ConversationFileContext";
import { useConversationMessageOpener } from "../../../workspace/ConversationMessageContext";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ChatBubble, GitBranch, Page, QuoteMessage, Xmark } from "iconoir-react";
import { createPortal } from "react-dom";
import { Dialog, Link } from "react-aria-components";
import { ConnectedSpaceName } from "./ConnectedSpaceName";
import { ChatReferenceGroup, OwnMessageQuote } from "./ChatMessageReferences";
import "./ChatReplyTable.css";
import { formatSelectionReplyComposerText } from "./messageSelectionReply";
import { requestAgentProfile } from "./agentProfileOpen";
import { useConversationMessageMetadata } from "../../../conversations/ConversationMessageMetadata";
import { isUUID } from "../../../utils/uuid";
import {
  getDefaultAssistantMentionToken,
  listBuiltInAssistantHandles,
} from "../../../assistants/localBuiltInAssistantCatalog";
import { Text } from "../../../components/Text";
import { textVariants } from "../../../styles/typography";
import { useChatTextSize } from "../../../theme/ThemeProvider";
import { Button, IconButton } from "../../../components/Button";
import { Surface } from "../../../components/Surface";
import { ContentHeader } from "../../../components/ContentHeader";
import { LoadingStatus } from "../../../components/LoadingStatus";
import { InlineNotice } from "../../../components/InlineNotice";
import { StudioMenu, StudioMenuItem } from "../../../components/aria/StudioMenu";
import { StudioPopover } from "../../../components/aria/StudioPopover";
import { controllerClient } from "../../../sdk/instafy";
import { useStatus } from "../../../status/useStatus";
import { addFloatingSurfaceViewportChangeListener, readStudioSafeAreaInsets } from "../../../utils/floatingSurfacePosition";
import { useWorkspaceTabs } from "../../../workspace/WorkspaceTabsProvider";
import { getAssistantMentionClass, resolveAssistantMentionToken } from "./assistantMentionUI";
import {
  connectedSourceRun,
  parseMessageContentBlocks,
  parseTeamFlowLine,
  tokenizeChatLine,
  type ChatLineTokenChunk,
  type ConversationReferenceDescriptor,
  type MessageListItem,
  type WorkspaceFileReferenceDescriptor,
} from "./chatMessageDialect";
import {
  describeKnownLinkHost,
  labelAlreadyNamesHost,
  readLinkHost,
} from "../../../components/chatLinkHosts";
import { resolveProxyUpstreamErrorGuidance } from "./proxyError";

type WorkspaceFileReferencePresentation = {
  // The chip shows the folder as a muted lead before the name, so two files
  // with the same name read apart. Null when the file sits at the root.
  folderLabel: string | null;
  nameLabel: string;
  title: string;
  ariaLabel: string;
  previewHeaderLabel: string;
  previewHeaderContext: string | null;
};

type WorkspaceFilePreviewHeaderParts = {
  lead: string | null;
  tail: string;
};

type WorkspaceFilePreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "ready";
      content: string;
      size: number;
      mimeType: string | null;
      truncated: boolean;
      linePreview: WorkspaceFilePreviewLine[] | null;
    }
  | { status: "error"; message: string; retryable?: boolean };

type WorkspaceFilePreviewLine = {
  lineNumber: number;
  text: string;
  highlighted: boolean;
};

type WorkspaceFilePreviewSyntaxLanguage =
  | "css"
  | "html"
  | "javascript"
  | "json"
  | "markdown"
  | "plaintext"
  | "python"
  | "rust"
  | "shell"
  | "typescript"
  | "yaml";

type WorkspaceFilePreviewSyntaxKind =
  | "comment"
  | "keyword"
  | "number"
  | "operator"
  | "plain"
  | "property"
  | "punctuation"
  | "string"
  | "type";

type WorkspaceFilePreviewSyntaxToken = {
  text: string;
  kind: WorkspaceFilePreviewSyntaxKind;
};

type WorkspaceFilePreviewPosition = {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
};

const WORKSPACE_FILE_PREVIEW_WIDTH_PX = 420;
const WORKSPACE_FILE_PREVIEW_MAX_HEIGHT_PX = 280;
const WORKSPACE_FILE_PREVIEW_MAX_CHARS = 3600;
const WORKSPACE_FILE_PREVIEW_CONTEXT_LINES = 5;
const WORKSPACE_FILE_PREVIEW_HOVER_DELAY_MS = 220;
const WORKSPACE_FILE_PREVIEW_TOUCH_DELAY_MS = 520;
const WORKSPACE_FILE_PREVIEW_TIMEOUT_MS = 5_000;
const WORKSPACE_FILE_PREVIEW_CACHE_TTL_MS = 30_000;
const WORKSPACE_FILE_PREVIEW_INTENT_EVENT = "instafy:workspace-file-preview-intent";
// Punctuation that reads as part of the chip before it and must not wrap alone.
const CHIP_TRAILING_PUNCTUATION_REGEX = /^[:;,.!?)\]]+/;
const INLINE_CODE_TOKEN_CLASS = [
  "inline rounded bg-slate-950/[0.025] px-[0.2em] py-[0.04em] font-mono text-[0.92em] leading-[1.18] text-slate-700 [box-decoration-break:clone] align-baseline",
  "dark:bg-white/[0.035] dark:text-slate-200",
].join(" ");
const LONG_INLINE_CODE_CLASS = [
  "my-2.5 block max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg bg-slate-950/[0.035] px-3 py-3 text-slate-700",
  "dark:bg-white/[0.055] dark:text-slate-200",
].join(" ");
const CODE_BLOCK_CLASS = [
  "block max-w-full overflow-x-auto whitespace-pre rounded-lg bg-slate-950/[0.035] px-3 py-3 font-mono text-[0.85em] leading-normal text-slate-700",
  "dark:bg-white/[0.055] dark:text-slate-200",
].join(" ");

// This is a layout decision for existing code tokens, not command detection.
// Keep the exact text (including whitespace) for selection and copying.
function inlineCodeNeedsBlock(value: string): boolean {
  return value.length > 80 || value.includes("\n");
}
// Comfortable reading measure for prose only (#207): even after the bubble
// shell stops overflowing, its own max-width still lets a line run to ~96
// characters. 70ch keeps paragraphs and list items in the 45–75ch range
// `leading-relaxed` was tuned for. Deliberately not applied to code blocks,
// command/output blocks, diff or file-change lists, tables, or image rows:
// those want the full bubble width.
const PROSE_MEASURE_CLASS = "max-w-[70ch]";
const GITHUB_REFERENCE_TOKEN_CLASS = [
  "inline-flex items-center gap-1 rounded-[0.34rem] bg-slate-950/[0.035] px-1.5 py-[0.08em] font-mono text-[0.92em] leading-[1.18] text-slate-700 no-underline ring-1 ring-inset ring-slate-900/10 shadow-[inset_0_-1px_0_rgba(15,23,42,0.07)] align-baseline transition hover:bg-slate-950/[0.06] hover:text-slate-900",
  "dark:bg-white/[0.055] dark:text-slate-200 dark:ring-white/[0.08] dark:shadow-[inset_0_-1px_0_rgba(255,255,255,0.045)] dark:hover:bg-white/[0.09] dark:hover:text-slate-50",
].join(" ");

type WorkspaceFilePreviewIntentEvent = CustomEvent<{ previewKey: string }>;

type WorkspaceFilePreviewCachedFile = {
  size: number;
  mimeType: string | null;
  contentText: string | null;
  isText: boolean;
};

type WorkspaceFilePreviewCacheEntry = {
  file: WorkspaceFilePreviewCachedFile;
  expiresAt: number;
};

type WorkspaceFilePreviewCacheRef = MutableRefObject<Map<string, WorkspaceFilePreviewCacheEntry>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function extractSelectionReply(
  metadata?: Record<string, unknown> | null,
): { reference: ConversationReferenceDescriptor | null; selectedQuote?: string } | null {
  if (!metadata) {
    return null;
  }
  const promptMetadata = isRecord(metadata.promptMetadata)
    ? metadata.promptMetadata
    : isRecord(metadata.prompt_metadata)
      ? metadata.prompt_metadata
      : null;
  const replyContextValue =
    metadata.replyContext ??
    metadata.reply_context ??
    promptMetadata?.replyContext ??
    promptMetadata?.reply_context;
  if (!isRecord(replyContextValue) || replyContextValue.kind !== "message_selection") {
    return null;
  }

  const conversationId = readTrimmedString(replyContextValue.conversationId ?? replyContextValue.conversation_id);
  const messageId = readTrimmedString(replyContextValue.messageId ?? replyContextValue.message_id);
  const selectedText = readTrimmedString(replyContextValue.selectedText ?? replyContextValue.selected_text);
  return {
    // Only a saved message can be opened, and those have UUIDs.
    reference: conversationId && isUUID(messageId) ? {
      kind: "message",
      raw: "",
      conversationId,
      messageId,
      label: "quoted source",
    } : null,
    selectedQuote: selectedText ? formatSelectionReplyComposerText({ context: { selectedText } }) : undefined,
  };
}

const JAVASCRIPT_TYPESCRIPT_PREVIEW_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "else",
  "export",
  "extends",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "interface",
  "let",
  "new",
  "of",
  "return",
  "throw",
  "try",
  "type",
  "typeof",
  "var",
  "while",
]);
const RUST_PREVIEW_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "const",
  "crate",
  "enum",
  "fn",
  "impl",
  "let",
  "match",
  "mod",
  "mut",
  "pub",
  "return",
  "self",
  "struct",
  "trait",
  "type",
  "use",
  "where",
]);
const PYTHON_PREVIEW_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "class",
  "def",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "if",
  "import",
  "in",
  "lambda",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);
const PREVIEW_BUILTIN_TYPES = new Set([
  "Array",
  "BigInt",
  "Boolean",
  "Map",
  "Number",
  "Promise",
  "Record",
  "Set",
  "String",
  "Uint8Array",
  "bigint",
  "boolean",
  "number",
  "string",
  "unknown",
  "void",
]);

function parseImportedRepoWorkspacePath(path: string): { repoFolder: string; relativePath: string } | null {
  const segments = path.split("/").filter(Boolean);
  if (segments.length < 3 || segments[0] !== "repos") {
    return null;
  }
  const repoFolder = segments[1]?.trim() ?? "";
  const relativePath = segments.slice(2).join("/");
  if (!repoFolder || !relativePath) {
    return null;
  }
  return { repoFolder, relativePath };
}

function formatWorkspaceFileReferencePresentation(
  reference: WorkspaceFileReferenceDescriptor,
): WorkspaceFileReferencePresentation {
  const rawLabel = reference.raw.trim() || reference.path;
  const path = reference.path.trim();
  if (!path) {
    return {
      folderLabel: null,
      nameLabel: rawLabel,
      title: rawLabel,
      ariaLabel: `Open workspace file: ${rawLabel}`,
      previewHeaderLabel: rawLabel,
      previewHeaderContext: null,
    };
  }

  const suffix = rawLabel.startsWith(path)
    ? rawLabel.slice(path.length)
    : rawLabel.match(/(?:#L\d+|:\d+)$/)?.[0] ?? "";
  const importedRepoPath = parseImportedRepoWorkspacePath(path);
  const userPath = importedRepoPath?.relativePath ?? path;
  const segments = userPath.split("/").filter(Boolean);
  const fileName = segments[segments.length - 1]?.trim();
  const nameLabel = fileName ? `${fileName}${suffix}` : rawLabel;
  // Keep the folders nearest the file: a deep path collapses from the left.
  const folderSegments = segments.slice(0, -1);
  const folderLabel =
    folderSegments.length === 0
      ? null
      : folderSegments.length <= 2
        ? `${folderSegments.join("/")}/`
        : `…/${folderSegments.slice(-2).join("/")}/`;
  const previewHeaderLabel = `${userPath}${suffix}`;
  const previewHeaderContext = importedRepoPath
    ? `Imported repo: ${importedRepoPath.repoFolder}`
    : null;
  const normalizedLabel = `${path}${suffix}`;
  const title = importedRepoPath
    ? `${previewHeaderLabel} - ${previewHeaderContext}. Workspace path: ${normalizedLabel}`
    : rawLabel === normalizedLabel
      ? rawLabel
      : `${previewHeaderLabel} - Original path: ${rawLabel}`;
  const ariaLabel = importedRepoPath
    ? `Open workspace file: ${previewHeaderLabel} in imported repo ${importedRepoPath.repoFolder}`
    : `Open workspace file: ${previewHeaderLabel}`;

  return {
    folderLabel,
    nameLabel,
    title,
    ariaLabel,
    previewHeaderLabel,
    previewHeaderContext,
  };
}

function formatWorkspaceFilePreviewHeaderParts(label: string): WorkspaceFilePreviewHeaderParts {
  const trimmedLabel = label.trim();
  if (!trimmedLabel) {
    return { lead: null, tail: label };
  }

  const suffixMatch = trimmedLabel.match(/(?:#L\d+|:\d+)$/);
  const suffix = suffixMatch?.[0] ?? "";
  const pathWithoutSuffix = suffix ? trimmedLabel.slice(0, -suffix.length) : trimmedLabel;
  const segments = pathWithoutSuffix.split("/").filter(Boolean);
  if (segments.length <= 1) {
    return { lead: null, tail: trimmedLabel };
  }

  return {
    lead: segments.length <= 5
      ? `${segments.slice(0, -1).join("/")}/`
      : `${segments[0]}/…/${segments.slice(-4, -1).join("/")}/`,
    tail: `${segments[segments.length - 1]}${suffix}`,
  };
}

function inferWorkspaceFilePreviewLanguage(
  path: string,
  mimeType?: string | null,
): WorkspaceFilePreviewSyntaxLanguage {
  const normalizedPath = path.trim().toLowerCase();
  const extension = normalizedPath.match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  switch (extension) {
    case "css":
      return "css";
    case "html":
    case "htm":
      return "html";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "json":
      return "json";
    case "md":
    case "markdown":
      return "markdown";
    case "py":
      return "python";
    case "rs":
      return "rust";
    case "sh":
    case "bash":
    case "zsh":
      return "shell";
    case "ts":
    case "tsx":
      return "typescript";
    case "yaml":
    case "yml":
      return "yaml";
    default:
      break;
  }

  const normalizedMimeType = (mimeType ?? "").trim().toLowerCase();
  if (normalizedMimeType.includes("typescript")) {
    return "typescript";
  }
  if (normalizedMimeType.includes("javascript")) {
    return "javascript";
  }
  if (normalizedMimeType.includes("json")) {
    return "json";
  }
  if (normalizedMimeType.includes("markdown")) {
    return "markdown";
  }
  if (normalizedMimeType.includes("css")) {
    return "css";
  }
  if (normalizedMimeType.includes("html")) {
    return "html";
  }
  return "plaintext";
}

function resolveWorkspaceFilePreviewKeywordKind(
  word: string,
  language: WorkspaceFilePreviewSyntaxLanguage,
  line: string,
  endIndex: number,
): WorkspaceFilePreviewSyntaxKind {
  if (PREVIEW_BUILTIN_TYPES.has(word)) {
    return "type";
  }
  if ((language === "javascript" || language === "typescript") && JAVASCRIPT_TYPESCRIPT_PREVIEW_KEYWORDS.has(word)) {
    return "keyword";
  }
  if (language === "rust" && RUST_PREVIEW_KEYWORDS.has(word)) {
    return "keyword";
  }
  if (language === "python" && PYTHON_PREVIEW_KEYWORDS.has(word)) {
    return "keyword";
  }
  if (language === "json") {
    const nextNonSpace = line.slice(endIndex).match(/\S/)?.[0] ?? "";
    if (nextNonSpace === ":") {
      return "property";
    }
  }
  return "plain";
}

function tokenizeWorkspaceFilePreviewLine(
  text: string,
  language: WorkspaceFilePreviewSyntaxLanguage,
): WorkspaceFilePreviewSyntaxToken[] {
  if (language === "markdown" || language === "plaintext") {
    return [{ text, kind: "plain" }];
  }

  const tokens: WorkspaceFilePreviewSyntaxToken[] = [];
  let index = 0;
  const pushToken = (tokenText: string, kind: WorkspaceFilePreviewSyntaxKind) => {
    if (tokenText.length > 0) {
      tokens.push({ text: tokenText, kind });
    }
  };

  while (index < text.length) {
    const char = text[index] ?? "";
    const rest = text.slice(index);

    if (/\s/.test(char)) {
      const match = rest.match(/^\s+/);
      const value = match?.[0] ?? char;
      pushToken(value, "plain");
      index += value.length;
      continue;
    }

    if (
      (["javascript", "typescript", "rust"].includes(language) && rest.startsWith("//")) ||
      (["python", "shell", "yaml"].includes(language) && rest.startsWith("#"))
    ) {
      pushToken(rest, "comment");
      break;
    }

    if (
      (["css", "javascript", "typescript", "rust"].includes(language) && rest.startsWith("/*")) ||
      (language === "html" && rest.startsWith("<!--"))
    ) {
      pushToken(rest, "comment");
      break;
    }

    if (char === "\"" || char === "'" || (char === "`" && ["javascript", "typescript", "shell"].includes(language))) {
      let cursor = index + 1;
      while (cursor < text.length) {
        const cursorChar = text[cursor];
        if (cursorChar === "\\") {
          cursor += 2;
          continue;
        }
        cursor += 1;
        if (cursorChar === char) {
          break;
        }
      }
      pushToken(text.slice(index, cursor), "string");
      index = cursor;
      continue;
    }

    const numberMatch = rest.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/);
    if (numberMatch) {
      pushToken(numberMatch[0], "number");
      index += numberMatch[0].length;
      continue;
    }

    const identifierMatch = rest.match(/^[A-Za-z_$][A-Za-z0-9_$-]*/);
    if (identifierMatch) {
      const word = identifierMatch[0];
      pushToken(
        word,
        resolveWorkspaceFilePreviewKeywordKind(word, language, text, index + word.length),
      );
      index += word.length;
      continue;
    }

    const operatorMatch = rest.match(/^(?:=>|===|!==|==|!=|<=|>=|\+\+|--|\|\||&&|[=+\-*/%<>!&|?:]+)/);
    if (operatorMatch) {
      pushToken(operatorMatch[0], "operator");
      index += operatorMatch[0].length;
      continue;
    }

    if (/^[()[\]{}.,;]/.test(char)) {
      pushToken(char, "punctuation");
      index += 1;
      continue;
    }

    pushToken(char, "plain");
    index += 1;
  }

  return tokens.length > 0 ? tokens : [{ text, kind: "plain" }];
}

function getWorkspaceFilePreviewSyntaxClass(kind: WorkspaceFilePreviewSyntaxKind): string {
  switch (kind) {
    case "comment":
      return "text-slate-400 italic dark:text-slate-500";
    case "keyword":
      return "font-semibold text-primary-700 dark:text-primary-300";
    case "number":
      return "text-amber-700 dark:text-amber-300";
    case "operator":
      return "text-slate-500 dark:text-slate-400";
    case "property":
      return "text-violet-700 dark:text-violet-300";
    case "punctuation":
      return "text-slate-500 dark:text-slate-400";
    case "string":
      return "text-emerald-700 dark:text-emerald-300";
    case "type":
      return "text-sky-700 dark:text-sky-300";
    case "plain":
    default:
      return "";
  }
}

function resolveWorkspaceFilePreviewPosition(anchor: HTMLElement): WorkspaceFilePreviewPosition {
  const rect = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const insets = readStudioSafeAreaInsets();
  const leftEdge = (viewport?.offsetLeft ?? 0) + insets.left + 12;
  const topEdge = (viewport?.offsetTop ?? 0) + insets.top + 12;
  const rightEdge = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth) - insets.right - 12;
  const bottomEdge = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight) - insets.bottom - 12;
  const composerTop = document.querySelector<HTMLElement>('[data-testid="chat-composer-overlay"]')?.getBoundingClientRect().top;
  const lowerBoundary = typeof composerTop === "number" && composerTop > topEdge && composerTop < bottomEdge
    ? composerTop - 12 : bottomEdge;
  const width = Math.min(WORKSPACE_FILE_PREVIEW_WIDTH_PX, Math.max(0, rightEdge - leftEdge));
  const left = Math.min(Math.max(leftEdge, rect.left), Math.max(leftEdge, rightEdge - width));
  const belowTop = Math.max(topEdge, rect.bottom + 10);
  const aboveBottom = Math.min(lowerBoundary, rect.top - 10);
  const availableBelow = Math.max(0, lowerBoundary - belowTop);
  const availableAbove = Math.max(0, aboveBottom - topEdge);

  if (availableBelow >= WORKSPACE_FILE_PREVIEW_MAX_HEIGHT_PX || availableBelow >= availableAbove) {
    return { left, top: belowTop, width, maxHeight: Math.min(WORKSPACE_FILE_PREVIEW_MAX_HEIGHT_PX, availableBelow) };
  }
  return {
    bottom: window.innerHeight - aboveBottom,
    left, width,
    maxHeight: Math.min(WORKSPACE_FILE_PREVIEW_MAX_HEIGHT_PX, availableAbove),
  };
}

function formatWorkspaceFilePreviewContent(
  content: string,
  targetLine?: number | null,
): { content: string; truncated: boolean; linePreview: WorkspaceFilePreviewLine[] | null } {
  const normalizedTargetLine =
    typeof targetLine === "number" && Number.isFinite(targetLine) && targetLine > 0
      ? Math.floor(targetLine)
      : null;
  if (normalizedTargetLine) {
    const lines = content.split(/\r\n|\n|\r/);
    const targetIndex = normalizedTargetLine - 1;
    if (targetIndex >= 0 && targetIndex < lines.length) {
      const startIndex = Math.max(0, targetIndex - WORKSPACE_FILE_PREVIEW_CONTEXT_LINES);
      const endIndex = Math.min(lines.length, targetIndex + WORKSPACE_FILE_PREVIEW_CONTEXT_LINES + 1);
      return {
        content: lines.slice(startIndex, endIndex).join("\n"),
        truncated: startIndex > 0 || endIndex < lines.length,
        linePreview: lines.slice(startIndex, endIndex).map((text, index) => {
          const lineNumber = startIndex + index + 1;
          return {
            lineNumber,
            text,
            highlighted: lineNumber === normalizedTargetLine,
          };
        }),
      };
    }
  }

  if (content.length <= WORKSPACE_FILE_PREVIEW_MAX_CHARS) {
    return { content, truncated: false, linePreview: null };
  }
  return {
    content: content.slice(0, WORKSPACE_FILE_PREVIEW_MAX_CHARS).trimEnd(),
    truncated: true,
    linePreview: null,
  };
}

function withWorkspaceFilePreviewTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeoutHandle = window.setTimeout(() => {
      reject(new Error("Preview is taking too long. Click the file to open it."));
    }, WORKSPACE_FILE_PREVIEW_TIMEOUT_MS);
    promise.then(
      (value) => {
        window.clearTimeout(timeoutHandle);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timeoutHandle);
        reject(error);
      },
    );
  });
}

function announceWorkspaceFilePreviewIntent(previewKey: string) {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(
    new CustomEvent(WORKSPACE_FILE_PREVIEW_INTENT_EVENT, {
      detail: { previewKey },
    }),
  );
}

function getWorkspaceFilePreviewCacheKey(projectId: string, path: string): string {
  return `${projectId}:${path}`;
}

function resolveCachedWorkspaceFilePreviewState(
  cachedFile: WorkspaceFilePreviewCachedFile,
  targetLine?: number | null,
): WorkspaceFilePreviewState {
  if (!cachedFile.isText || cachedFile.contentText === null) {
    return { status: "error", message: "Preview is only available for text files." };
  }
  const preview = formatWorkspaceFilePreviewContent(cachedFile.contentText, targetLine ?? null);
  return {
    status: "ready",
    content: preview.content,
    size: cachedFile.size,
    mimeType: cachedFile.mimeType,
    truncated: preview.truncated,
    linePreview: preview.linePreview,
  };
}

function WorkspaceFileReferenceChip({
  reference,
  row,
  projectId,
  onOpen,
  previewCacheRef,
}: {
  reference: WorkspaceFileReferenceDescriptor;
  row: boolean;
  projectId?: string | null;
  onOpen: (reference: WorkspaceFileReferenceDescriptor) => void;
  previewCacheRef: WorkspaceFilePreviewCacheRef;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const previewBodyRef = useRef<HTMLDivElement | null>(null);
  const previewId = useId();
  const touchStartRef = useRef<{ x: number; y: number; dispose: () => void } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const suppressNextClickRef = useRef(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPinned, setPreviewPinned] = useState(false);
  const [previewPosition, setPreviewPosition] = useState<WorkspaceFilePreviewPosition | null>(null);
  const [previewState, setPreviewState] = useState<WorkspaceFilePreviewState>({ status: "idle" });
  const previewLoadKeyRef = useRef<string | null>(null);
  const previewStateRef = useRef<WorkspaceFilePreviewState>({ status: "idle" });
  const [previewLoadNonce, setPreviewLoadNonce] = useState(0);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);

  const canNavigate = Boolean(reference.path.trim().length > 0);
  const presentation = formatWorkspaceFileReferencePresentation(reference);
  const previewHeaderParts = formatWorkspaceFilePreviewHeaderParts(presentation.previewHeaderLabel);
  const previewLineSuffix = previewHeaderParts.tail.match(/(?:#L\d+|:\d+)$/)?.[0] ?? "";
  const previewLanguage = inferWorkspaceFilePreviewLanguage(
    reference.path,
    previewState.status === "ready" ? previewState.mimeType : null,
  );
  const previewKey = `${projectId ?? ""}:${reference.path}:${reference.line ?? ""}`;
  const previewLineNumberColumnWidth =
    previewState.status === "ready" && previewState.linePreview
      ? `${Math.max(2, ...previewState.linePreview.map((line) => String(line.lineNumber).length))}ch`
      : "2ch";
  const renderPreviewSyntaxContent = (content: string, keyPrefix: string) =>
    content.split(/(\r\n|\n|\r)/).map((part, partIndex) => {
      if (part === "\r\n" || part === "\n" || part === "\r") {
        return part;
      }
      return tokenizeWorkspaceFilePreviewLine(part, previewLanguage).map((token, tokenIndex) => (
        <span
          key={`${keyPrefix}-${partIndex}-${tokenIndex}`}
          data-syntax-kind={token.kind === "plain" ? undefined : token.kind}
          className={getWorkspaceFilePreviewSyntaxClass(token.kind) || undefined}
        >
          {token.text}
        </span>
      ));
    });

  const clearTimer = useCallback((timerRef: MutableRefObject<number | null>) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearTouch = useCallback(() => {
    touchStartRef.current?.dispose();
    touchStartRef.current = null;
  }, []);

  const cancelTouchPreview = useCallback(() => {
    clearTouch();
    suppressNextClickRef.current = true;
    setPreviewOpen(false);
  }, [clearTouch]);

  useEffect(() => {
    previewStateRef.current = previewState;
  }, [previewState]);

  const openPreview = useCallback((pinned = false) => {
    const anchor = anchorRef.current;
    if (!anchor || !canNavigate) {
      return;
    }
    clearTimer(hoverTimerRef);
    clearTimer(hideTimerRef);
    setPreviewPinned(pinned);
    if (pinned) anchor.focus({ preventScroll: true });
    setPreviewPosition(resolveWorkspaceFilePreviewPosition(anchor));
    if (previewStateRef.current.status !== "ready") {
      previewLoadKeyRef.current = null;
      setPreviewState({ status: "idle" });
      setPreviewLoadNonce((current) => current + 1);
    }
    setPreviewOpen(true);
  }, [canNavigate, clearTimer]);

  const scheduleHidePreview = useCallback(() => {
    if (previewPinned) return;
    clearTimer(hideTimerRef);
    hideTimerRef.current = window.setTimeout(() => {
      setPreviewOpen(false);
    }, 120);
  }, [clearTimer, previewPinned]);

  const cancelHidePreview = useCallback(() => {
    clearTimer(hideTimerRef);
  }, [clearTimer]);

  useEffect(() => {
    setPreviewOpen(false);
    setPreviewPosition(null);
    setPreviewState({ status: "idle" });
    previewLoadKeyRef.current = null;
    setPreviewLoadNonce(0);
    setActionMenuOpen(false);
    suppressNextClickRef.current = false;
    return clearTouch;
  }, [clearTouch, previewKey]);

  useEffect(() => {
    const handlePreviewIntent = (event: Event) => {
      const detail = (event as WorkspaceFilePreviewIntentEvent).detail;
      if (!detail || detail.previewKey === previewKey) {
        return;
      }
      clearTimer(hoverTimerRef);
      clearTimer(hideTimerRef);
      clearTouch();
      setPreviewOpen(false);
      setPreviewPosition(null);
      setActionMenuOpen(false);
      suppressNextClickRef.current = false;
    };
    window.addEventListener(WORKSPACE_FILE_PREVIEW_INTENT_EVENT, handlePreviewIntent);
    return () => {
      window.removeEventListener(WORKSPACE_FILE_PREVIEW_INTENT_EVENT, handlePreviewIntent);
    };
  }, [clearTimer, clearTouch, previewKey]);

  useEffect(() => {
    if (!previewOpen) {
      return;
    }
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) {
        return;
      }
      setPreviewPosition(resolveWorkspaceFilePreviewPosition(anchor));
    };
    const removeViewportListener = addFloatingSurfaceViewportChangeListener(updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      removeViewportListener();
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [previewOpen]);

  useEffect(() => {
    if (!previewOpen) {
      return;
    }
    if (previewPinned) return; // The shared popover owns explicit-preview dismissal and focus.
    const handlePointerDownOutside = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (anchorRef.current?.contains(target) || previewRef.current?.contains(target)) {
        return;
      }
      setPreviewOpen(false);
    };
    // Escape mirrors the action-menu sibling below: every dismissible
    // floating surface answers the keyboard.
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPreviewOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDownOutside, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDownOutside, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [previewOpen, previewPinned]);

  useEffect(() => {
    if (!actionMenuOpen) return;
    return addFloatingSurfaceViewportChangeListener(() => setActionMenuOpen(false));
  }, [actionMenuOpen]);

  useEffect(() => {
    return () => {
      clearTimer(hoverTimerRef);
      clearTimer(hideTimerRef);
    };
  }, [clearTimer]);

  useEffect(() => {
    if (
      !previewOpen ||
      previewStateRef.current.status !== "idle" ||
      previewLoadKeyRef.current === previewKey
    ) {
      return;
    }
    previewLoadKeyRef.current = previewKey;
    const path = reference.path.trim();
    const activeProjectId = projectId?.trim() ?? "";
    if (!activeProjectId) {
      setPreviewState({ status: "error", message: "Pick a space before previewing files." });
      return;
    }
    if (!path) {
      setPreviewState({ status: "error", message: "Missing file path." });
      return;
    }
    const cache = previewCacheRef.current;
    const cacheKey = getWorkspaceFilePreviewCacheKey(activeProjectId, path);
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      setPreviewState(resolveCachedWorkspaceFilePreviewState(cached.file, reference.line ?? null));
      return;
    }
    if (cached) {
      cache.delete(cacheKey);
    }

    let cancelled = false;
    const request = new AbortController();
    setPreviewState({ status: "loading" });
    void (async () => {
      try {
        const result = await withWorkspaceFilePreviewTimeout(
          controllerClient.workspace.files.read({
            projectId: activeProjectId,
            path,
            runtimeId: null,
            timeoutMs: WORKSPACE_FILE_PREVIEW_TIMEOUT_MS,
            signal: request.signal,
          }),
        );
        if (cancelled) {
          return;
        }
        if (!result) {
          setPreviewState({ status: "error", message: "Unable to load preview.", retryable: true });
          return;
        }
        cache.set(cacheKey, {
          file: {
            size: result.size,
            mimeType: result.mimeType,
            contentText: result.contentText,
            isText: result.isText,
          },
          expiresAt: Date.now() + WORKSPACE_FILE_PREVIEW_CACHE_TTL_MS,
        });
        if (!result.isText || result.contentText === null) {
          setPreviewState({ status: "error", message: "Preview is only available for text files." });
          return;
        }
        const preview = formatWorkspaceFilePreviewContent(result.contentText, reference.line ?? null);
        setPreviewState({
          status: "ready",
          content: preview.content,
          size: result.size,
          mimeType: result.mimeType,
          truncated: preview.truncated,
          linePreview: preview.linePreview,
        });
      } catch (error) {
        if (cancelled) {
          return;
        }
        // The preview gave up, but the file may still be arriving.
        request.abort();
        // Controller errors can include internal paths or transport details.
        const timedOut = error instanceof Error && error.message === "Preview is taking too long. Click the file to open it.";
        setPreviewState({ status: "error", message: timedOut
          ? "Preview is taking too long. Try again or open the file."
          : "Couldn't load this preview. Try again or open the file.", retryable: true });
      }
    })();

    return () => {
      cancelled = true;
      request.abort();
    };
  }, [previewCacheRef, previewOpen, previewLoadNonce, previewKey, projectId, reference.line, reference.path]);

  useEffect(() => {
    if (!previewOpen || previewState.status !== "ready" || !previewState.linePreview) {
      return;
    }
    const previewBody = previewBodyRef.current;
    const highlightedLine = previewBody?.querySelector<HTMLElement>('[data-preview-line-highlighted="true"]');
    if (!previewBody || !highlightedLine) {
      return;
    }
    previewBody.scrollTop = Math.max(0, highlightedLine.offsetTop - Math.max(0, (previewBody.clientHeight - highlightedLine.offsetHeight) / 2));
  }, [previewOpen, previewPinned, previewState]);

  const handleMouseEnter = useCallback(() => {
    if (actionMenuOpen || previewPinned && previewOpen) return;
    announceWorkspaceFilePreviewIntent(previewKey);
    clearTimer(hideTimerRef);
    clearTimer(hoverTimerRef);
    hoverTimerRef.current = window.setTimeout(() => openPreview(), WORKSPACE_FILE_PREVIEW_HOVER_DELAY_MS);
  }, [actionMenuOpen, clearTimer, openPreview, previewKey, previewOpen, previewPinned]);

  const handleMouseLeave = useCallback(() => {
    clearTimer(hoverTimerRef);
    scheduleHidePreview();
  }, [clearTimer, scheduleHidePreview]);

  const handlePointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLSpanElement>) => {
      if (event.pointerType !== "mouse") {
        return;
      }
      handleMouseEnter();
    },
    [handleMouseEnter],
  );

  const handlePointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLSpanElement>) => {
      if (event.pointerType !== "mouse") {
        clearTouch();
        return;
      }
      handleMouseLeave();
    },
    [clearTouch, handleMouseLeave],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === "mouse" || event.isPrimary === false) {
        return;
      }
      clearTouch();
      announceWorkspaceFilePreviewIntent(previewKey);
      suppressNextClickRef.current = false;
      const timer = window.setTimeout(() => {
        clearTouch();
        suppressNextClickRef.current = true;
        openPreview(true);
      }, WORKSPACE_FILE_PREVIEW_TOUCH_DELAY_MS);
      // Capture scroll from any ancestor, but only for the pending hold.
      // Otherwise every file in the transcript runs a handler on every swipe.
      window.addEventListener("scroll", cancelTouchPreview, { capture: true, passive: true });
      touchStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        dispose: () => {
          window.clearTimeout(timer);
          window.removeEventListener("scroll", cancelTouchPreview, true);
        },
      };
    },
    [cancelTouchPreview, clearTouch, openPreview, previewKey],
  );

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = touchStartRef.current;
    if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 8) return;
    cancelTouchPreview();
  }, [cancelTouchPreview]);

  const handlePointerCancel = useCallback(() => {
    clearTouch();
    suppressNextClickRef.current = false;
  }, [clearTouch]);

  const handleClick = useCallback(() => {
    // A tap can also fire mouseenter. Chat stays mounted behind the opened file.
    clearTimer(hoverTimerRef);
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    setPreviewOpen(false);
    onOpen(reference);
  }, [clearTimer, onOpen, reference]);

  const openActionMenu = useCallback(() => {
    if (!canNavigate) return;
    announceWorkspaceFilePreviewIntent(previewKey);
    clearTimer(hoverTimerRef);
    clearTouch();
    clearTimer(hideTimerRef);
    setPreviewOpen(false);
    setPreviewPosition(null);
    // Right-click does not focus buttons in every browser. Record the return
    // target before the shared popover moves focus into its keyboard menu.
    anchorRef.current?.focus({ preventScroll: true });
    setActionMenuOpen(true);
  }, [canNavigate, clearTimer, clearTouch, previewKey]);

  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    openActionMenu();
  }, [openActionMenu]);

  const handlePreviewFromMenu = useCallback(() => {
    setActionMenuOpen(false);
    openPreview(true);
  }, [openPreview]);

  const handleOpenFromMenu = useCallback(() => {
    setActionMenuOpen(false);
    setPreviewOpen(false);
    onOpen(reference);
  }, [onOpen, reference]);

  const previewContents = (
    <>
      <ContentHeader density="compact" titleAs="p"
        title={<span className="flex min-w-0 items-baseline" title={presentation.title}
          data-testid="chat-message-file-reference-preview-header">
          {previewHeaderParts.lead ? <Text as="span" variant="bodyStrong" tone="muted" className="min-w-0 truncate">{previewHeaderParts.lead}</Text> : null}
          <span className="inline-flex min-w-0 max-w-full flex-none">
            <span className="truncate">{previewLineSuffix ? previewHeaderParts.tail.slice(0, -previewLineSuffix.length) : previewHeaderParts.tail}</span>
            {previewLineSuffix ? <span className="shrink-0">{previewLineSuffix}</span> : null}
          </span>
        </span>} titleText={presentation.title}
        subtitle={presentation.previewHeaderContext}
        truncateSubtitle
        titleAccessory={previewPinned ? <IconButton variant="ghost" tone="muted" aria-label="Close file preview"
          title="Close file preview" onPress={() => setPreviewOpen(false)}><Xmark className="size-4" aria-hidden="true" /></IconButton> : undefined}
      />
      <div className="relative min-h-0 overflow-auto overscroll-contain px-4 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-500" data-testid="chat-message-file-reference-preview-body"
        ref={previewBodyRef} tabIndex={previewPinned && previewState.status === "ready" ? 0 : undefined}
        role={previewPinned ? "region" : undefined}
        aria-label={previewPinned ? "File preview content" : undefined}>
        {previewState.status === "loading" || previewState.status === "idle" ? <LoadingStatus>Loading preview…</LoadingStatus>
          : previewState.status === "error" ? <InlineNotice appearance="inline" tone={previewState.retryable ? "danger" : "info"}
            role={previewPinned ? "status" : undefined} density="comfortable"
            actions={previewPinned && previewState.retryable ? <Button preset="inline" variant="ghost" onPress={(event) => {
              // Keep keyboard focus on the preview while Retry is replaced by progress.
              event.target.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
              previewLoadKeyRef.current = null;
              previewStateRef.current = { status: "idle" };
              setPreviewState({ status: "idle" });
              setPreviewLoadNonce((value) => value + 1);
            }}>Try again</Button> : undefined}>{previewState.message}</InlineNotice>
          : previewState.linePreview ? (
              <Text as="span" variant="mono" className="block leading-5">
                {previewState.linePreview.map((line) => (
                  <span
                    key={line.lineNumber}
                    data-line-number={line.lineNumber}
                    data-preview-line-highlighted={line.highlighted ? "true" : undefined}
                    style={{ gridTemplateColumns: `${previewLineNumberColumnWidth} minmax(0, 1fr)` }}
                    className={[
                      "grid gap-2 rounded-md px-1",
                      line.highlighted
                        ? "bg-primary-50 text-primary-950 ring-1 ring-inset ring-primary-200 dark:bg-primary-400/15 dark:text-primary-50 dark:ring-primary-300/25"
                        : "",
                    ].join(" ")}
                  >
                    <span className="select-none text-right text-slate-400 dark:text-slate-500">
                      {line.lineNumber}
                    </span>
                    <span className="min-w-0 whitespace-pre-wrap break-words">
                      {line.text.length > 0 ? renderPreviewSyntaxContent(line.text, `line-${line.lineNumber}`) : " "}
                    </span>
                  </span>
                ))}
              </Text>
            ) : (
              <Text as="span" variant="mono" className="block whitespace-pre-wrap break-words leading-5">
                {renderPreviewSyntaxContent(previewState.content, "content")}
              </Text>
            )}
      </div>
      {previewPinned ? <div className="shrink-0 px-4 pb-3">
        <Button preset="inline" variant="ghost" onPress={handleOpenFromMenu}>Open file</Button>
      </div> : null}
    </>
  );

  return (
    <span
      className={row ? "relative flex min-w-0" : "relative inline-flex min-w-0 max-w-full align-baseline"}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <button
        ref={anchorRef}
        type="button"
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={clearTouch}
        onPointerCancel={handlePointerCancel}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            event.stopPropagation();
            openActionMenu();
          }
        }}
        aria-keyshortcuts="Shift+F10"
        aria-describedby={previewOpen && !previewPinned ? previewId : undefined}
        disabled={!canNavigate}
        data-testid="chat-message-file-reference-inline"
        data-workspace-path={reference.path}
        title={presentation.title}
        aria-label={presentation.ariaLabel}
        className={fileReferenceClass(row, canNavigate)}
      >
        {row && <Page className={ARTIFACT_ICON} aria-hidden="true" />}
        {presentation.folderLabel ? (
          // The folder gives way first, so the name and its line stay readable.
          <span className="flex min-w-0 max-w-full items-baseline">
            <span
              data-testid="chat-message-file-reference-folder"
              className="min-w-0 truncate text-slate-600 group-hover/file-ref:text-slate-700 dark:text-slate-400 dark:group-hover/file-ref:text-slate-300"
            >
              {presentation.folderLabel}
            </span>
            <span data-testid="chat-message-file-reference-name" className="min-w-0 max-w-full flex-none truncate">
              {presentation.nameLabel}
            </span>
          </span>
        ) : (
          <span data-testid="chat-message-file-reference-name" className="block min-w-0 max-w-full truncate">
            {presentation.nameLabel}
          </span>
        )}
        {row && canNavigate && <ChatArtifactChevron />}
      </button>
      <StudioPopover isOpen={actionMenuOpen} onOpenChange={setActionMenuOpen} triggerRef={anchorRef} placement="bottom start" layout="menu">
        <StudioMenu
          autoFocus="first"
          aria-label={`File actions for ${presentation.previewHeaderLabel}`}
          data-testid="chat-message-file-reference-menu"
          onAction={(key) => { if (key === "preview") handlePreviewFromMenu(); else handleOpenFromMenu(); }}
        >
          <StudioMenuItem id="preview">Preview</StudioMenuItem>
          <StudioMenuItem id="open">Open</StudioMenuItem>
        </StudioMenu>
      </StudioPopover>
      <StudioPopover isOpen={previewOpen && previewPinned} onOpenChange={setPreviewOpen} triggerRef={anchorRef}
        placement="top start" offset={8} containerPadding={12} className="w-[420px] max-w-[calc(100vw-24px)]">
        <Dialog aria-label={`Preview ${presentation.previewHeaderLabel}`} data-testid="chat-message-file-reference-preview"
          className="flex min-h-0 flex-col outline-none"
          style={{ maxHeight: previewPosition?.maxHeight ?? WORKSPACE_FILE_PREVIEW_MAX_HEIGHT_PX }}>
          {previewContents}
        </Dialog>
      </StudioPopover>
      {previewOpen && !previewPinned && previewPosition ? createPortal(
        <div ref={previewRef} id={previewId} role="tooltip" data-testid="chat-message-file-reference-preview"
          className="fixed z-50 flex min-h-0 text-left"
          style={previewPosition}
          onMouseEnter={cancelHidePreview} onMouseLeave={scheduleHidePreview}>
          <Surface tone="floating" shadow="md" className="flex min-h-0 w-full flex-col overflow-hidden">
            {previewContents}
          </Surface>
        </div>, document.body,
      ) : null}
    </span>
  );
}

// Octicon-style glyphs (git-pull-request / issue-opened) inlined so the chip
// needs no icon-font or remote asset; the paths inherit the chip's text color.
function GitHubReferenceGlyph({ kind }: { kind: "pull" | "issue" }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-testid="chat-message-github-reference-glyph"
      className="h-[0.92em] w-[0.92em] flex-none fill-current opacity-75"
    >
      {kind === "pull" ? (
        <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />
      ) : (
        <>
          <path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z" />
          <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z" />
        </>
      )}
    </svg>
  );
}

const headingTags = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
const draftWords = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

// The moving gradient can repaint on every frame even far below the
// reader. Pause only the sweep. Word arrivals finish on their original
// timeline so already received words never fade in again on return.
function observeDraftTail(node: HTMLSpanElement | null) {
  if (!node) return;
  return observeChatMotion(node, (outside) => {
    node.style.animationPlayState = outside ? "paused" : "";
  });
}

// Walk back at most four words, even in scripts without spaces. Keep long
// unbroken tokens still. Stable offsets let just the new words fade in.
function DraftTail({ text }: { text: string }) {
  const segments = draftWords?.segment(text);
  const words: ReactNode[] = [];
  let start = text.length;
  for (let cursor = start; cursor > 0 && words.length < 4; ) {
    const part = segments?.containing(cursor - 1);
    if (!part || text.length - part.index > 96) break;
    cursor = part.index;
    // WebKit reports standalone numbers as non-words, including a streaming list title.
    if (!part.isWordLike && !/^\p{Nd}/u.test(part.segment)) continue;
    words.unshift(<span key={cursor}>{text.slice(cursor, start)}</span>);
    start = cursor;
  }
  if (!words.length) return text;
  return (
    <>
      {text.slice(0, start)}
      <span ref={observeDraftTail} className="chat-reply-tail">{words}</span>
    </>
  );
}

export type MessageContentProps = {
  content: string;
  isOwnMessage?: boolean;
  isAssistantReply?: boolean;
  isReplyDraft?: boolean;
  isStoppedReply?: boolean;
  /** The verified, unedited quote of the preceding agent reply, including its byline. */
  repeatedQuote?: string;
  className?: string;
  metadata?: Record<string, unknown> | null;
  projectId?: string | null;
  mentionableAgentHandles?: string[] | null;
};

// A new snapshot can change block boundaries (e.g. a pipe table or a
// previously unfinished list). Always parse the blocks and the live tail.
// Reuse only exact, completed inline strings under the same mention rules.
// Keep a single draft's cache bounded even if a retry rewrites the answer.
function createDraftTokenizer(handles: ReadonlySet<string>) {
  const complete = new Map<string, ChatLineTokenChunk[]>();
  let characters = 0;
  return (line: string, endsDraft: boolean) => {
    if (endsDraft) return tokenizeChatLine(line, handles, true);
    const cached = complete.get(line);
    if (cached) return cached;
    const tokens = tokenizeChatLine(line, handles);
    if (complete.size < 512 && characters + line.length <= 128 * 1024) {
      complete.set(line, tokens);
      characters += line.length;
    }
    return tokens;
  };
}

type MessageNavigationActions = Pick<ReturnType<typeof useWorkspaceTabs>, "openConversationTab" | "openPanelTab" | "requestUrlPush"> &
  Pick<ReturnType<typeof useStatus>, "showStatus">;

export const MessageContent = memo(function MessageContent(props: MessageContentProps) {
  const metadata = useConversationMessageMetadata();
  const { openConversationTab, openPanelTab, requestUrlPush } = useWorkspaceTabs();
  const { showStatus } = useStatus();
  const navigationRef = useRef({ openConversationTab, openPanelTab, requestUrlPush, showStatus });
  useLayoutEffect(() => {
    navigationRef.current = { openConversationTab, openPanelTab, requestUrlPush, showStatus };
  }, [openConversationTab, openPanelTab, requestUrlPush, showStatus]);
  const navigation = useMemo<MessageNavigationActions>(() => ({
    openConversationTab: (...args) => navigationRef.current.openConversationTab(...args),
    openPanelTab: (...args) => navigationRef.current.openPanelTab(...args),
    requestUrlPush: (...args) => navigationRef.current.requestUrlPush(...args),
    showStatus: (...args) => navigationRef.current.showStatus(...args),
  }), []);
  return <MessageContentBody {...props} {...metadata} navigation={navigation} />;
});

const MessageContentBody = memo(function MessageContentBody({
  content,
  isOwnMessage,
  isAssistantReply,
  isReplyDraft,
  isStoppedReply,
  repeatedQuote,
  className,
  metadata,
  projectId,
  mentionableAgentHandles,
  extraAgentHandles,
  resolveConversationLocalId,
  navigation,
}: MessageContentProps & ReturnType<typeof useConversationMessageMetadata> & { navigation: MessageNavigationActions }) {
  const bodyVariant = useChatTextSize() === "16" ? "bodyLg" : "body";
  const upstreamGuidance = resolveProxyUpstreamErrorGuidance(content);
  const upstreamSummary = upstreamGuidance?.summary ?? null;
  const displayContent = upstreamSummary ?? content;
  const contentBlocks = useMemo(() => {
    const blocks = parseMessageContentBlocks(displayContent, isOwnMessage, isReplyDraft);
    if (!isReplyDraft) return blocks;
    const list = blocks.at(-2);
    const tail = blocks.at(-1);
    // A split emphasis opener has no visible text to carry the shimmer yet.
    if (tail?.kind === "paragraph" && /^\*{1,2}$/.test(tail.line)) blocks.pop();
    // A bare "2." briefly gets a paragraph's larger margin. Keep the shimmer
    // on the previous item until the next marker has text or the line ends.
    if (list?.kind === "list" && list.ordered && tail?.kind === "paragraph" && /\n\d+[.)]?[ \t]*$/.test(displayContent)) {
      const next = (list.start ?? 1) + list.items.filter(item => item.depth === 0).length;
      if (`${next}.`.startsWith(tail.line) || `${next})`.startsWith(tail.line)) blocks.pop();
    }
    return blocks;
  }, [displayContent, isOwnMessage, isReplyDraft]);
  // A stopped reply can still end halfway through a Markdown token.
  // Keep the draft formatting, but animate only while the reply is live.
  const draftEnd = isReplyDraft || isStoppedReply ? contentBlocks.at(-1) : undefined;
  const firstQuoteBlockIndex = useMemo(
    () => contentBlocks.findIndex((block) => block.kind === "quote"),
    [contentBlocks],
  );
  const selectionReply = useMemo(() => extractSelectionReply(metadata), [metadata]);
  // Message rows only need metadata, not useConversation's history polling and run effects.
  const agentMentionHandles = useMemo(() => {
    const handles = new Set<string>(listBuiltInAssistantHandles());
    const mergedHandles = [...(extraAgentHandles ?? []), ...(mentionableAgentHandles ?? [])];
    for (const handle of mergedHandles) {
      const trimmed = handle.trim();
      if (!trimmed) {
        continue;
      }
      const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
      const normalized = withoutAt.trim().toLowerCase();
      if (!normalized) {
        continue;
      }
      handles.add(normalized);
    }
    return handles;
  }, [extraAgentHandles, mentionableAgentHandles]);
  const tokenize = useMemo(() => isReplyDraft
    ? createDraftTokenizer(agentMentionHandles)
    : (line: string, endsDraft: boolean) => tokenizeChatLine(line, agentMentionHandles, endsDraft),
  [agentMentionHandles, isReplyDraft]);
  const agentMentionClass = getAssistantMentionClass(resolveAssistantMentionToken(getDefaultAssistantMentionToken()));
  const { openConversationTab, openPanelTab, requestUrlPush, showStatus } = navigation;
  const workspaceFilePreviewCacheRef = useRef<Map<string, WorkspaceFilePreviewCacheEntry>>(new Map());

  const handleProxyErrorAction = useCallback(() => {
    if (upstreamGuidance?.actionKind !== "open_ai_settings") {
      return;
    }
    requestUrlPush();
    openPanelTab("ai", { activate: true });
  }, [openPanelTab, requestUrlPush, upstreamGuidance?.actionKind]);

  const openConversationFile = useConversationFileOpener();
  const openConversationMessage = useConversationMessageOpener();
  const handleWorkspaceFileClick = useCallback(
    (reference: WorkspaceFileReferenceDescriptor) => {
      if (typeof window === "undefined") {
        return;
      }
      const trimmedPath = reference.path.trim();
      if (!trimmedPath) {
        return;
      }
      const detail: {
        path: string;
        projectId?: string | null;
        returnTarget?: "assistant";
        line?: number;
      } = { path: trimmedPath };
      detail.returnTarget = "assistant";
      if (projectId) {
        detail.projectId = projectId;
      }
      if (typeof reference.line === "number" && reference.line > 0) {
        detail.line = reference.line;
      }
      if (openConversationFile) {
        openConversationFile(detail);
        return;
      }
      openInCodePanel(detail, openPanelTab, requestUrlPush);
    },
    [openConversationFile, openPanelTab, projectId, requestUrlPush],
  );

  const handleConversationReferenceClick = useCallback(
    (reference: ConversationReferenceDescriptor) => {
      const conversationId = reference.conversationId.trim();
      if (!conversationId) {
        return;
      }
      if (reference.connectedProjectId) {
        if (!openConversationMessage?.({ projectId, connectedProjectId: reference.connectedProjectId, conversationControllerId: conversationId })) {
          showStatus("This connected chat is unavailable here.", "info", 3500, { forceVisible: true });
        }
        // Never reinterpret a refused connected reference in the current space.
        return;
      }
      const exactMessageId = reference.kind === "message" ? reference.messageId?.trim() : null;
      if (openConversationMessage?.({ projectId, conversationControllerId: conversationId, messageId: exactMessageId || undefined })) {
        return;
      }
      // Only standalone renderers without a route owner use the tab fallback.
      const localConversationId = !openConversationMessage && resolveConversationLocalId(conversationId)?.trim();
      if (!localConversationId) {
        const referenceKindLabel =
          reference.kind === "conversation" ? "conversation" : reference.kind === "thread" ? "thread" : "message";
        const label =
          reference.label?.trim() ||
          (reference.kind === "conversation"
            ? "referenced conversation"
            : reference.kind === "thread"
              ? "referenced thread"
              : "referenced message");
        showStatus(
          `That ${referenceKindLabel} reference is not available here: ${label}.`,
          "info",
          3500,
          { forceVisible: true },
        );
        return;
      }
      requestUrlPush();
      openConversationTab(localConversationId);
    },
    [openConversationMessage, openConversationTab, projectId, requestUrlPush, resolveConversationLocalId, showStatus],
  );

  const renderConversationReferenceButton = (
    reference: ConversationReferenceDescriptor,
    key: string,
    spacingClassName = "mx-0.5",
  ) => {
    const target = reference.connectedProjectId;
    const render = (space: string | null) => renderReference(reference, key, spacingClassName, space);
    return target && openConversationMessage && isUUID(projectId) && target !== projectId.toLowerCase()
      ? <ConnectedSpaceName key={key} source={projectId} target={target}>{render}</ConnectedSpaceName>
      : render(null);
  };

  const renderReference = (
    reference: ConversationReferenceDescriptor,
    key: string,
    spacingClassName: string,
    space: string | null,
  ) => {
    const chatLabel =
      reference.label?.trim() ||
      (reference.kind === "conversation"
        ? "Referenced conversation"
        : reference.kind === "thread"
          ? "Referenced thread"
          : "Referenced message");
    const referenceKindLabel =
      reference.kind === "conversation" ? "conversation" : reference.kind === "thread" ? "thread" : "message";
    const canNavigate = reference.connectedProjectId
      ? Boolean(openConversationMessage && projectId)
      : Boolean(resolveConversationLocalId(reference.conversationId)?.trim());
    const stableTargetLabel =
      reference.kind === "message" && reference.messageId
        ? `${reference.conversationId}/${reference.messageId}`
        : reference.conversationId;
    const prefix = space ? space + " › " : "";
    const chat = prefix && chatLabel.startsWith(prefix) ? chatLabel.slice(prefix.length) : chatLabel;
    const label = prefix + chat;
    // Cap the space independently so even a short chat title stays visible.
    const breadcrumb = space ? <>
      <span className={isOwnMessage ? "font-normal" : "max-w-[clamp(6rem,30cqi,10rem)] truncate font-normal"}>{space}</span>
      <span aria-hidden="true" className="shrink-0 whitespace-pre font-normal">{" › "}</span>
      <span className={isOwnMessage ? undefined : "min-w-0 truncate"}>{chat}</span>
    </> : chat;
    const actionLabel = canNavigate
      ? `Open referenced ${referenceKindLabel}: ${label}`
      : `Referenced ${referenceKindLabel} is unavailable: ${label}`;
    const title = reference.connectedProjectId ? actionLabel : `${actionLabel}\nStable ${referenceKindLabel} id: ${stableTargetLabel}`;
    if (isOwnMessage) {
      return (
        <Link key={key} onPress={() => handleConversationReferenceClick(reference)}
          data-testid="chat-message-inline-reference"
          data-inline-ref-kind={reference.kind}
          data-conversation-id={reference.conversationId}
          data-message-id={reference.messageId ?? undefined}
          aria-label={actionLabel}
          className="chat-own-reference cursor-pointer rounded px-0.5 py-1 text-[13px] font-medium text-primary-700 hover:bg-primary-500/10 focus-visible:outline-2 focus-visible:outline-primary-600 dark:text-primary-200 dark:focus-visible:outline-primary-300">
          <ChatBubble className="me-1 inline size-3.5 shrink-0 align-[-2px]" aria-hidden="true"
            data-testid="chat-message-inline-reference-icon" />
          <span title={title}>{breadcrumb}</span>
        </Link>
      );
    }
    return (
      <button
        key={key}
        type="button"
        onClick={() => handleConversationReferenceClick(reference)}
        data-testid="chat-message-inline-reference"
        data-inline-ref-kind={reference.kind}
        data-conversation-id={reference.conversationId}
        data-message-id={reference.messageId ?? undefined}
        aria-label={actionLabel}
        className={[
          spacingClassName,
          "inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium align-middle ring-1 ring-inset transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:focus-visible:ring-primary-300",
          "bg-primary-500/10 text-primary-700 ring-primary-500/25 dark:bg-primary-500/15 dark:text-primary-100 dark:ring-primary-300/30",
          canNavigate
            ? "cursor-pointer hover:bg-primary-500/15 hover:ring-primary-500/40 dark:hover:bg-primary-500/25 dark:hover:ring-primary-300/50"
            : "cursor-pointer opacity-80 hover:bg-primary-500/15 hover:ring-primary-500/35 dark:hover:bg-primary-500/20 dark:hover:ring-primary-300/40",
        ]
          .filter(Boolean)
          .join(" ")}
        title={title}
      >
        <ChatBubble
          className="h-3.5 w-3.5 flex-none text-primary-600 dark:text-primary-200"
          aria-hidden="true"
          data-testid="chat-message-inline-reference-icon"
        />
        <span className={space ? "flex min-w-0 max-w-[18rem] sm:max-w-[24rem]" : "block min-w-0 max-w-[18rem] truncate sm:max-w-[24rem]"}>{breadcrumb}</span>
      </button>
    );
  };

  const renderQuoteSourceBadge = (reference: ConversationReferenceDescriptor | null) => {
    if (!reference) {
      if (isOwnMessage) return null;
      return (
        <Text as="span" tone="muted" aria-hidden="true" className="shrink-0 py-1">
          <QuoteMessage className="size-4" />
        </Text>
      );
    }

    const canNavigate = reference.connectedProjectId
      ? Boolean(openConversationMessage && projectId)
      : Boolean(resolveConversationLocalId(reference.conversationId)?.trim());
    const actionLabel = canNavigate
      ? "Open quoted source"
      : "Quoted source is unavailable here";
    return (
      <IconButton variant="ghost" tone="muted" className={isOwnMessage
        ? "min-h-11 min-w-11 shrink-0 text-primary-700 dark:text-primary-200" : "shrink-0"}
        onPress={() => handleConversationReferenceClick(reference)}
        data-testid="chat-message-quote-source-reference"
        data-conversation-id={reference.conversationId}
        data-message-id={reference.messageId ?? undefined}
        aria-label={actionLabel} title={actionLabel}>
        <QuoteMessage className={isOwnMessage ? "size-[18px]" : "size-4"} aria-hidden="true" />
      </IconButton>
    );
  };

  const renderInlineToken = (
    token: ChatLineTokenChunk,
    tokenIndex: number,
    keyPrefix: string,
    { inQuote = false, row = false, endsDraft = false } = {},
  ): ReactNode => {
      if (token.type === "text") {
        return token.value;
      }
      if (token.type === "strong" || token.type === "emphasis") {
        const key = `${keyPrefix}-${token.type}-${tokenIndex}`;
        const children = renderInlineTokens(token.value, key, { inQuote, endsDraft });
        return token.type === "strong"
          ? <strong key={key} className="font-semibold text-slate-900 dark:text-slate-50">{children}</strong>
          : <em key={key}>{children}</em>;
      }
      if (token.type === "inline-code") {
        const block = inlineCodeNeedsBlock(token.value);
        return (
          <code
            key={`${keyPrefix}-inline-code-${tokenIndex}`}
            data-testid="chat-message-inline-code"
            data-code-layout={block ? "block" : "inline"}
            className={block ? "font-mono text-[0.92em] leading-normal" : INLINE_CODE_TOKEN_CLASS}
          >
            {endsDraft ? <DraftTail text={token.value} /> : token.value}
          </code>
        );
      }
      if (token.type === "github-reference") {
        const reference = token.value;
        const label = `${reference.owner}/${reference.repo}#${reference.number}`;
        return (
          <a
            key={`${keyPrefix}-${reference.url}-${tokenIndex}`}
            href={reference.url}
            target="_blank"
            rel="noopener noreferrer"
            title={reference.url}
            aria-label={`Open GitHub ${reference.kind === "pull" ? "pull request" : "issue"} ${label}`}
            data-testid="chat-message-github-reference"
            data-github-ref-kind={reference.kind}
            className={GITHUB_REFERENCE_TOKEN_CLASS}
          >
            <GitHubReferenceGlyph kind={reference.kind} />
            <span className="whitespace-nowrap">{label}</span>
          </a>
        );
      }
      if (token.type === "link") {
        const reference = token.value;
        const host = readLinkHost(reference.url);
        // A URL we cannot parse is not made pressable. There is nothing
        // trustworthy to show the person about where it would take them.
        if (!host) {
          return <span key={`${keyPrefix}-link-${tokenIndex}`}>{reference.label}</span>;
        }
        const known = describeKnownLinkHost(reference.url);
        const KnownMark = known?.mark;
        // Chat text arrives near-verbatim from a model that reads SKILL.md
        // files fetched from arbitrary repositories, and a markdown link shows
        // only its label. An approved host wears its own mark, so the person
        // reads the product. Any other host is written out beside the label,
        // so a pack cannot put a familiar word over an address nobody vetted.
        const showHost = !known && !labelAlreadyNamesHost(reference.label, host);
        return (
          <a
            key={`${keyPrefix}-${reference.url}-${tokenIndex}`}
            href={reference.url}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-primary-600 underline underline-offset-2 hover:text-primary-700 dark:text-primary-300 dark:hover:text-primary-200"
            title={reference.url}
            data-testid="chat-message-link"
            data-link-host={host}
            data-link-known={known ? "true" : "false"}
          >
            {KnownMark ? (
              <KnownMark
                className="mr-1 inline h-[0.92em] w-[0.92em] flex-none align-[-0.08em]"
                aria-hidden
              />
            ) : null}
            {reference.label}
            {showHost ? (
              <span className="ml-1 font-normal opacity-80" data-testid="chat-message-link-host">
                ({host})
              </span>
            ) : null}
          </a>
        );
      }
      if (token.type === "assistant-mention" || token.type === "agent-mention") {
        // A mention is the agent's name, and clicking it opens the agent's
        // profile (ChatPanel hosts the card for these anchor-less opens).
        const mentionClass =
          token.type === "assistant-mention"
            ? getAssistantMentionClass(token.value)
            : agentMentionClass;
        return (
          <button
            key={`${keyPrefix}-${token.value}-${tokenIndex}`}
            type="button"
            onClick={() => requestAgentProfile(token.value)}
            className={`${mentionClass} cursor-pointer text-left align-baseline [font:inherit] hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40`}
            title={`View profile for ${token.value}`}
            data-testid="chat-agent-mention"
          >
            {token.value}
          </button>
        );
      }
      if (token.type === "conversation-reference") {
        return renderConversationReferenceButton(
          token.value,
          `${keyPrefix}-${token.value.kind}:${token.value.conversationId}:${token.value.messageId ?? ""}:${tokenIndex}`,
        );
      }
      const reference = token.value;
      const format = modelFormat(reference.path);
      if (format) {
        return <ChatModelReference
          key={`${keyPrefix}-${projectId}-${reference.path}-${tokenIndex}`}
          format={format}
          row={row}
          path={reference.path}
          previewProjectId={isAssistantReply && !isOwnMessage && !inQuote ? projectId : null}
          onOpen={() => handleWorkspaceFileClick(reference)}
        />;
      }
      return (
        <WorkspaceFileReferenceChip
          key={`${keyPrefix}-${reference.path}-${tokenIndex}`}
          row={row}
          reference={reference}
          projectId={projectId}
          onOpen={handleWorkspaceFileClick}
          previewCacheRef={workspaceFilePreviewCacheRef}
        />
      );
  };

  const canGroupSources = isAssistantReply && !isOwnMessage && !isReplyDraft;

  // An inline chip and the punctuation right after it are one unit: "`AGENTS.md`:"
  // must never wrap with the ":" orphaned on the next line (#191). A chip token
  // followed by punctuation renders with that punctuation. Text code may wrap
  // within the available width; long snippets share their block with trailing
  // punctuation, kept as a sibling outside the copyable code text.
  const renderInlineTokens = (
    line: string, keyPrefix: string,
    { inQuote = false, endsDraft = false, groupSources = false, tokens = tokenize(line, endsDraft) } = {},
  ): ReactNode[] => {
    const nodes: ReactNode[] = [];
    // A period after a bold word or a code span is its own text token.
    const tail = isReplyDraft && endsDraft ? tokens.findLast(token => token.type !== "text" || !/^[\s\p{P}]+$/u.test(token.value)) : null;
    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
      const token = tokens[tokenIndex];
      if (!token) {
        continue;
      }
      const group = groupSources && token.type === "conversation-reference" && connectedSourceRun(tokens, tokenIndex);
      if (group) tokenIndex = group.end;
      const nextToken = tokens[tokenIndex + 1];
      const gluedPunctuation =
        (token.type === "inline-code" ||
          token.type === "workspace-file" ||
          token.type === "conversation-reference" ||
          token.type === "github-reference") &&
        nextToken?.type === "text"
          ? (nextToken.value.match(CHIP_TRAILING_PUNCTUATION_REGEX)?.[0] ?? "")
          : "";
      const rendered = group ? (
        <ChatReferenceGroup inline punctuation={gluedPunctuation} key={`${keyPrefix}-sources-${tokenIndex}`}
          links={group.references.map((reference, i) => renderConversationReferenceButton(reference, "source-" + i, "mx-0.5 min-w-0"))} />
      ) : renderInlineToken(token, tokenIndex, keyPrefix, { inQuote, endsDraft: token === tail });
      if (group || (token.type === "inline-code" && inlineCodeNeedsBlock(token.value))) {
        nodes.push(group ? rendered : (
          <span
            key={`${keyPrefix}-long-code-${tokenIndex}`}
            data-testid="chat-message-long-code"
            className={LONG_INLINE_CODE_CLASS}
          >
            {rendered}{gluedPunctuation}
          </span>
        ));
        if (gluedPunctuation && nextToken?.type === "text") {
          nodes.push(nextToken.value.slice(gluedPunctuation.length));
          tokenIndex += 1;
        }
        continue;
      }
      if (!gluedPunctuation || nextToken?.type !== "text") {
        nodes.push(rendered);
        continue;
      }
      nodes.push(
        <span
          key={`${keyPrefix}-chip-glue-${tokenIndex}`}
          data-testid="chat-message-chip-glue"
          className={token.type === "inline-code"
            ? "inline-block max-w-full whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
            : token.type === "conversation-reference" && isOwnMessage ? "whitespace-normal" : "whitespace-nowrap"}
        >
          {rendered}
          {gluedPunctuation}
        </span>,
      );
      const remainder = nextToken.value.slice(gluedPunctuation.length);
      if (remainder) {
        nodes.push(remainder);
      }
      tokenIndex += 1;
    }
    // Chips can consume punctuation and leave the rest as a separate string.
    const last = tail?.type === "text" && nodes.at(-1);
    if (typeof last === "string") {
      nodes[nodes.length - 1] = <DraftTail key="draft-end" text={last} />;
    }
    return nodes;
  };

  // One list grammar at every depth (#167): a fixed 1.25rem indent step,
  // ordered markers a shade darker than bullets (they carry sequence), bullet
  // glyphs stepping disc → circle → square so levels read distinctly, and the
  // sublist sitting on the same half-step rhythm as sibling items so the
  // indent, not extra air, does the grouping (#191).
  const renderListLevel = (
    items: MessageListItem[],
    depth: number,
    keyPrefix: string,
    start: number | undefined,
    spacingClassName: string,
  ): ReactNode => {
    const ordered = items[0]?.ordered ?? false;
    const ListElement = ordered ? "ol" : "ul";
    const renderedItems: ReactNode[] = [];
    let index = 0;
    while (index < items.length) {
      const item = items[index];
      if (!item || item.depth < depth) {
        break;
      }
      const itemKey = `${keyPrefix}-item-${index}`;
      let nextIndex = index + 1;
      while (nextIndex < items.length && (items[nextIndex]?.depth ?? 0) > depth) {
        nextIndex += 1;
      }
      const nestedItems = items.slice(index + 1, nextIndex);
      renderedItems.push(
        <li
          key={itemKey}
          className={`pl-1 ${PROSE_MEASURE_CLASS} whitespace-pre-wrap break-words [overflow-wrap:anywhere]`}
        >
          {renderInlineTokens(item.text, itemKey, {
            groupSources: canGroupSources, endsDraft: draftEnd?.kind === "list" && item === draftEnd.items.at(-1),
          })}
          {nestedItems.length > 0
            ? renderListLevel(nestedItems, depth + 1, `${itemKey}-sub`, undefined, "mt-0.5")
            : null}
        </li>,
      );
      index = nextIndex;
    }
    const markerClassName = ordered
      ? "list-decimal marker:font-medium marker:text-slate-500 dark:marker:text-slate-400"
      : `${
          depth === 0
            ? "list-disc"
            : depth === 1
              ? "[list-style-type:circle]"
              : "[list-style-type:square]"
        } marker:text-slate-400 dark:marker:text-slate-500`;
    return (
      <ListElement
        key={keyPrefix}
        start={ordered ? start : undefined}
        data-testid={depth === 0 ? "chat-message-list" : "chat-message-sublist"}
        data-list-depth={depth}
        className={[spacingClassName, markerClassName, "space-y-0.5 pl-5"]
          .filter(Boolean)
          .join(" ")}
      >
        {renderedItems}
      </ListElement>
    );
  };

  const bodyClass = className ?? `${textVariants[bodyVariant]} break-words [overflow-wrap:anywhere]`;
  return (
    <div
      data-chat-reply-body={isAssistantReply || isReplyDraft || undefined}
      // Opening Markdown like ** can arrive before any visible characters.
      className={`min-w-0 max-w-full ${isReplyDraft ? "min-h-[1lh]" : ""} ${bodyClass}`}
    >
      {contentBlocks.map((block, blockIndex) => {
        const blockSpacingClassName = blockIndex > 0 ? "mt-2" : block.kind === "list" ? "mt-1" : "";
        const paragraph = block.kind === "paragraph" ? block.line : "";
        const teamFlow = paragraph ? parseTeamFlowLine(paragraph, isOwnMessage) : null;
        if (teamFlow) {
          if (isOwnMessage) {
            return (
              <ChatReferenceGroup key={"refs-" + blockIndex}
                label={paragraph.slice(0, paragraph.indexOf("[[")).trim()}
                links={teamFlow.references.map((reference, i) => renderConversationReferenceButton(reference, "ref-" + i))} />
            );
          }
          return (
            <div
              key={`team-flow-${blockIndex}`}
              data-testid="team-flow-inline-status"
              className={[
                blockSpacingClassName,
                "flex max-w-full flex-wrap items-center gap-1.5 text-xs",
              ]
                .filter(Boolean)
                .join(" ")}
              aria-label={`${teamFlow.references.length} referenced workstream${teamFlow.references.length === 1 ? "" : "s"}`}
            >
              <span
                className="inline-flex min-w-0 items-center gap-1 rounded-full bg-slate-50 px-2 py-1 font-medium text-slate-500 ring-1 ring-inset ring-slate-200 dark:bg-slate-900/60 dark:text-slate-300 dark:ring-slate-700"
                title="Referenced workstreams"
                data-testid="team-flow-team-chip"
              >
                <GitBranch
                  aria-hidden="true"
                  className="h-3.5 w-3.5 flex-none -scale-x-100 text-primary-600 dark:text-primary-300"
                />
                <span>{teamFlow.label}</span>
              </span>
              {teamFlow.references.map((reference, referenceIndex) =>
                renderConversationReferenceButton(
                  reference,
                  `team-flow-${blockIndex}-${reference.kind}:${reference.conversationId}:${reference.messageId ?? ""}:${referenceIndex}`,
                  "",
                ),
              )}
            </div>
          );
        }
        if (block.kind === "quote") {
          const selection = blockIndex === firstQuoteBlockIndex ? selectionReply : null;
          const sourceReferenceForQuote = selection?.reference ?? null;
          if (isOwnMessage) {
            return (
              <OwnMessageQuote key={"quote-" + blockIndex} lines={block.lines}
                repeatedQuote={blockIndex === contentBlocks.length - 1 ? repeatedQuote : undefined}
                selectedQuote={selection?.selectedQuote}
                sourceButton={renderQuoteSourceBadge(sourceReferenceForQuote)}
                renderLine={(line, index) => renderInlineTokens(line, "quote-" + blockIndex + "-line-" + index, { inQuote: true })}
              />
            );
          }
          return (
            <blockquote
              key={`quote-${blockIndex}`}
              className={[
                blockSpacingClassName,
                "relative rounded-xl border border-slate-200/70 bg-slate-100/70 px-3 pb-2 pt-3 text-slate-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-white/10 dark:bg-white/[0.055] dark:text-slate-200 dark:shadow-none",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
              {block.lines.map((line, lineIndex) => (
                <p
                  key={`quote-${blockIndex}-line-${lineIndex}`}
                  className={lineIndex > 0 ? "mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "whitespace-pre-wrap break-words [overflow-wrap:anywhere]"}
                >
                  {line ? renderInlineTokens(line, `quote-${blockIndex}-line-${lineIndex}`, {
                    inQuote: true, endsDraft: block === draftEnd && lineIndex === block.lines.length - 1,
                  }) : "\u00a0"}
                </p>
              ))}
              </div>
              {renderQuoteSourceBadge(sourceReferenceForQuote)}
              </div>
            </blockquote>
          );
        }
        if (block.kind === "code") {
          // A fence that opened inside a list item keeps the item's content
          // indent and sits closer to the line that introduced it (#167).
          const codeSpacingClassName =
            blockIndex > 0 ? (block.inListItem ? "mt-1.5" : "mt-2") : "";
          return (
            <pre
              key={`code-${blockIndex}`}
              data-testid="chat-message-code-block"
              data-code-language={block.language ?? undefined}
              data-in-list-item={block.inListItem ? "true" : undefined}
              className={[
                codeSpacingClassName,
                block.inListItem ? "ml-5" : "",
                CODE_BLOCK_CLASS,
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <code>{isReplyDraft && block === draftEnd ? <DraftTail text={block.lines.join("\n")} /> : block.lines.join("\n")}</code>
            </pre>
          );
        }
        if (block.kind === "table") {
          // A real table, not pipes in a paragraph. Cells (and the link
          // labels in them, which chat otherwise breaks anywhere) wrap at word
          // boundaries; when the chat column is too narrow for the columns
          // (chat beside a pane, a phone) the table scrolls sideways inside
          // its own frame instead of widening the bubble.
          const cellAlign = (columnIndex: number) => block.align[columnIndex] ?? undefined;
          const wideReply = isAssistantReply && !isOwnMessage && block.header.length >= 4;
          return (
            <div
              key={`table-${blockIndex}`}
              data-testid="chat-message-table"
              role="region"
              aria-label="Table"
              tabIndex={0}
              onFocus={wideReply ? event => {
                // Reverse tabbing can leave a source behind the sticky column.
                // Ask the browser to honor the frame's scroll padding again.
                const { currentTarget, target } = event;
                if (currentTarget.scrollLeft > 0 && target !== currentTarget && target.matches(":focus-visible")) {
                  target.scrollIntoView({ block: "nearest", inline: "nearest" });
                }
              } : undefined}
              className={[
                blockIndex > 0 ? "mt-3" : "",
                wideReply ? "chat-reply-table" : "",
                "max-w-full overflow-x-auto rounded-lg border border-slate-200/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 dark:border-white/10",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <table className="w-full border-collapse text-left text-[0.8125rem] leading-snug [overflow-wrap:normal] [&_a]:[word-break:normal]">
                <thead className="bg-slate-50 dark:bg-white/[0.04]">
                  <tr>
                    {block.header.map((cell, columnIndex) => (
                      <th
                        key={`table-${blockIndex}-head-${columnIndex}`}
                        scope="col"
                        style={{ textAlign: cellAlign(columnIndex) }}
                        className="min-w-[3.5rem] border-b border-slate-200/80 px-2 py-1.5 align-bottom font-semibold break-words dark:border-white/10"
                      >
                        {renderInlineTokens(cell, `table-${blockIndex}-head-${columnIndex}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr
                      key={`table-${blockIndex}-row-${rowIndex}`}
                      className={rowIndex > 0 ? "border-t border-slate-200/70 dark:border-white/[0.07]" : ""}
                    >
                      {row.map((cell, columnIndex) => (
                        <td
                          key={`table-${blockIndex}-row-${rowIndex}-${columnIndex}`}
                          style={{ textAlign: cellAlign(columnIndex) }}
                          className="min-w-[3.5rem] px-2 py-1.5 align-top break-words"
                        >
                          {cell ? renderInlineTokens(cell, `table-${blockIndex}-row-${rowIndex}-${columnIndex}`, {
                            endsDraft: block === draftEnd && row === block.rows.at(-1) && columnIndex === row.length - 1,
                          }) : null}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === "list") {
          return renderListLevel(
            block.items,
            0,
            `list-${blockIndex}`,
            block.ordered ? block.start : undefined,
            blockSpacingClassName,
          );
        }

        // A list of links delivered by the assistant can span soft breaks.
        // Keep ordinary prose, quotes, lists and punctuated references inline.
        const tokens = tokenize(block.line, block === draftEnd);
        if (block.kind === "paragraph" && isAssistantReply && !isOwnMessage) {
          const files = tokens.filter(token => token.type === "workspace-file");
          if (files.length && tokens.every(token => token.type === "workspace-file" ||
            (token.type === "text" && !token.value.trim()))) {
            return (
              <ul key={`artifacts-${blockIndex}`} className={`ml-[var(--thread-artifact-offset,0px)] space-y-2.5 ${blockSpacingClassName}`}>
                {files.map((file, index) => (
                  <li key={`${file.value.path}-${index}`}>
                    <ChatArtifactCard data-testid="chat-artifact-file" pressable>
                      {renderInlineToken(file, index, `artifact-${blockIndex}`, { row: true })}
                    </ChatArtifactCard>
                  </li>
                ))}
              </ul>
            );
          }
        }
        const heading = block.kind === "heading" ? headingTags[block.level - 1] : null;
        // Keep a possible "1." visible, but give it list spacing until the line resolves.
        const firstMarker = isReplyDraft && block === draftEnd &&
          /^[ \t]*1[.)]?$/.test(paragraph) && !/\n[ \t]*$/.test(displayContent);
        return (
          <Text
            as={heading ?? "p"}
            key={`paragraph-${blockIndex}`}
            variant={heading ? "subtitleStrong" : bodyVariant}
            tone="inherit"
            className={[
              firstMarker ? blockSpacingClassName : blockIndex > 0 ? "mt-4" : "",
              PROSE_MEASURE_CLASS,
              "whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            {renderInlineTokens(block.line, `paragraph-${blockIndex}`, {
              tokens, endsDraft: block === draftEnd,
              groupSources: canGroupSources && block.kind === "paragraph",
            })}
          </Text>
        );
      })}
      {upstreamGuidance?.detail || upstreamGuidance?.actionLabel ? (
        <InlineNotice
          tone="danger"
          role="alert"
          data-testid="chat-message-proxy-error-guidance"
          className="mt-3 max-w-xl"
          actions={upstreamGuidance.actionLabel && upstreamGuidance.actionKind === "open_ai_settings" ? (
            <Button
              type="button"
              preset="inline"
              variant="outline"
              data-testid="chat-message-proxy-error-action"
              onPress={handleProxyErrorAction}
            >
              {upstreamGuidance.actionLabel}
            </Button>
          ) : null}
        >
          {upstreamGuidance.detail}
        </InlineNotice>
      ) : null}
    </div>
  );
});
